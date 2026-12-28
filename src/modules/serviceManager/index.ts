import { EventEmitter, l10n, Uri } from 'vscode';
import * as path from 'path';
import app from '../../app';
import logger from '../../logger';
import { simplifyPath } from '../../helper';
import { getActiveTextEditor, showErrorMessage, showWarningMessage } from '../../host';
import * as output from '../../ui/output';
import { formatBytes } from '../../utils';
import { UResource, FileService, TransferTask } from '../../core';
import { TransferDirection } from '../../core/transferTask';
import { baseEquivalentProfile } from '../../core/mergeProfile';
import { validateConfig } from '../config';
import watcherService from '../fileWatcher';
import Trie from './trie';

export type TransferEventType = 'queued' | 'start' | 'done' | 'progress';

export interface TransferEvent {
  type: TransferEventType;
  task: TransferTask;
  error?: Error | null;
}

const transferEventEmitter = new EventEmitter<TransferEvent>();
export const onTransferEvent = transferEventEmitter.event;

const WIN_DRIVE_REGEX = /^([a-zA-Z]):/;
const isWindows = process.platform === 'win32';

// tracks aggregate upload/download progress across all file services for the status bar
let queuedTransferCount = 0;
let doneTransferCount = 0;

// Progress events stop when a connection dies, so nothing would ever repaint
// the stale speed/ETA. A low-frequency tick re-checks for stalls while busy.
const STALL_CHECK_INTERVAL = 1000;
let stallTicker: ReturnType<typeof setInterval> | null = null;
const stalledTasks = new Set<TransferTask>();

function stopStallTicker() {
  if (stallTicker) {
    clearInterval(stallTicker);
    stallTicker = null;
  }
  stalledTasks.clear();
}

function checkStalls() {
  const running = getRunningTransformTasks();
  running.forEach(task => {
    if (task.isStalled === stalledTasks.has(task)) {
      return;
    }
    if (task.isStalled) {
      stalledTasks.add(task);
    } else {
      stalledTasks.delete(task);
    }
    transferEventEmitter.fire({ type: 'progress', task });
  });
  stalledTasks.forEach(task => {
    if (!running.includes(task)) {
      stalledTasks.delete(task);
    }
  });
  updateTransferProgress();
}

export function resetTransferProgress() {
  queuedTransferCount = 0;
  doneTransferCount = 0;
  stopStallTicker();
  app.transferBarItem.hide();
}

function updateTransferProgress() {
  if (queuedTransferCount === 0) {
    return;
  }

  if (doneTransferCount >= queuedTransferCount) {
    queuedTransferCount = 0;
    doneTransferCount = 0;
    stopStallTicker();
    app.transferBarItem.hide();
    return;
  }

  if (!stallTicker) {
    stallTicker = setInterval(checkStalls, STALL_CHECK_INTERVAL);
  }

  let message = l10n.t('Transferring {0}/{1} files', doneTransferCount, queuedTransferCount);
  // omit the figure until at least one in-flight task has a defined rate,
  // rather than showing a misleading "0 B/s" before any samples exist
  const running = getRunningTransformTasks();
  const moving = running.filter(task => !task.isStalled);
  const rates = moving
    .map(task => task.bytesPerSecond)
    .filter((rate): rate is number => rate !== undefined);
  if (running.length > 0 && moving.length === 0) {
    message += ' — ' + l10n.t('stalled');
  } else if (rates.length > 0) {
    const combinedBytesPerSecond = rates.reduce((sum, rate) => sum + rate, 0);
    message += ` — ${formatBytes(combinedBytesPerSecond)}/s`;
  }

  app.transferBarItem.showMsg(message);
  app.transferBarItem.show();
}

// A failed batch would otherwise pop one modal per file. Collect failures for a
// short window and show a single message pointing at the output channel, where
// every failure is logged in full.
const FAILURE_REPORT_WINDOW = 2000;

let failureCount = 0;
let failureReportTimer: ReturnType<typeof setTimeout> | null = null;

function reportTransferFailure(error: Error, context: string) {
  logger.error(error instanceof Error ? `${error.stack}` : `${error}`, context);

  failureCount += 1;
  if (failureReportTimer) {
    return;
  }

  failureReportTimer = setTimeout(() => {
    const count = failureCount;
    failureReportTimer = null;
    failureCount = 0;

    const message =
      count === 1
        ? l10n.t('1 file failed to transfer')
        : l10n.t('{0} files failed to transfer', count);
    const showLog = l10n.t('Show Log');
    showErrorMessage(message, showLog).then(result => {
      if (result === showLog) {
        output.show();
      }
    });
  }, FAILURE_REPORT_WINDOW);
}

const serviceManager = new Trie<FileService>(
  {},
  {
    delimiter: path.sep,
  }
);

function maskConfig(config) {
  const copy = {};
  const MASK = '******';
  Object.keys(config).forEach(key => {
    const configValue = config[key];
    switch (key) {
      case 'username':
      case 'password':
      case 'passphrase':
        copy[key] = MASK;
        break;
      case 'interactiveAuth':
        if (Array.isArray(configValue)) {
          copy[key] = configValue.map(phrase => MASK);
        } else {
          copy[key] = configValue;
        }
        break;
      default:
        copy[key] = configValue;
    }
  });
  return copy;
}

function normalizePathForTrie(pathname) {
  if (isWindows) {
    const device = pathname.substr(0, 2);
    if (device.charAt(1) === ':') {
      // lowercase drive letter
      pathname = pathname[0].toLowerCase() + pathname.substr(1);
    }
  }

  return path.normalize(pathname);
}

export function getBasePath(context: string, workspace: string) {
  let dirpath;
  if (context) {
    if (path.isAbsolute(context)) {
      dirpath = context;
      if (isWindows) {
        const contextBeginWithDrive = context.match(WIN_DRIVE_REGEX);
        // if a windows user omit drive, we complete it with a drive letter same with the workspace one
        if (!contextBeginWithDrive) {
          const workspaceDrive = workspace.match(WIN_DRIVE_REGEX);
          if (workspaceDrive) {
            const drive = workspaceDrive[1];
            dirpath = path.join(`${drive}:`, context);
          }
        }
      }
    } else {
      // Don't use path.resolve bacause it may change the root dir of workspace!
      // Example: On window path.resove('\\a\\b\\c') will result to '<drive>:\\a\\b\\c'
      // We know workspace must be a absolute path and context is a relative path to workspace,
      // so path.join will suit our requirements.
      dirpath = path.join(workspace, context);
    }
  } else {
    dirpath = workspace;
  }

  return normalizePathForTrie(dirpath);
}

function updateAvailableProfiles() {
  const profiles = new Set<string>();
  getAllFileService().forEach(service => {
    service.getAvailableProfiles().forEach(profile => profiles.add(profile));
  });
  app.state.availableProfiles = Array.from(profiles);
}

// drop the active profile when it's no longer defined by any config.
// call this after a config reload has recreated the file services --
// checking during dispose would wrongly reset a still-valid profile.
export function reconcileActiveProfile() {
  if (app.state.profile && !app.state.availableProfiles.includes(app.state.profile)) {
    app.state.profile = null;
  }
}

// recompute the uploadOnSave value shown in the status bar. Prefer the config
// tied to the active editor, falling back to the sole service when there's
// exactly one. Leaves it unknown (null) when it can't be resolved.
export function refreshUploadOnSaveState() {
  let service: FileService | undefined;

  const activeEditor = getActiveTextEditor();
  if (activeEditor) {
    service = getFileService(activeEditor.document.uri);
  }
  if (!service) {
    const services = getAllFileService();
    service = services.length === 1 ? services[0] : undefined;
  }

  if (!service) {
    app.state.uploadOnSave = null;
    return;
  }

  try {
    app.state.uploadOnSave = Boolean(service.getConfig().uploadOnSave);
  } catch (error) {
    app.state.uploadOnSave = null;
  }
}

const sharedContextWarned = new Set<string>();

// Services are keyed by local folder, so a second config for the same folder
// replaces the first. A reload disposes the old services before this runs.
function warnSharedContext(basePath: string, config: any) {
  const replaced = serviceManager.get(basePath);
  if (!replaced) {
    return;
  }

  const replacedLabel = replaced.name || replaced.getRawConfig().host;
  const label = config.name || config.host;
  logger.warn(
    `"${replacedLabel}" and "${label}" both map ${basePath}; "${replacedLabel}" is ignored`
  );
  // reloads happen on every sftp.json save, so notify once per folder
  if (sharedContextWarned.has(basePath)) {
    return;
  }
  sharedContextWarned.add(basePath);
  showWarningMessage(
    l10n.t(
      '"{0}" is ignored because "{1}" uses the same local folder ({2}). Give each config its own "context", or use profiles to deploy one folder to several servers.',
      replacedLabel,
      label,
      simplifyPath(basePath)
    )
  );
}

export function createFileService(config: any, workspace: string) {
  // defaultProfile (else the profile identical to the base config) picks the starting profile;
  // a config reload (an edit, the upload-on-save toggle) must keep whatever the user switched to
  const profileNames = config.profiles ? Object.keys(config.profiles) : [];
  const keepCurrent = !!app.state.profile && profileNames.includes(app.state.profile);
  const startProfile = config.defaultProfile || baseEquivalentProfile(config);
  if (startProfile && !keepCurrent) {
    app.state.profile = startProfile;
  }

  const normalizedBasePath = getBasePath(config.context, workspace);
  const service = new FileService(normalizedBasePath, workspace, config);

  logger.info(`config at ${normalizedBasePath}`, maskConfig(config));

  warnSharedContext(normalizedBasePath, config);
  serviceManager.add(normalizedBasePath, service);
  service.name = config.name;
  service.setConfigValidator(validateConfig);
  service.setWatcherService(watcherService);
  service.onQueueTransfer(task => {
    queuedTransferCount++;
    updateTransferProgress();
    transferEventEmitter.fire({ type: 'queued', task });
  });
  service.beforeTransfer(task => {
    const { localFsPath, transferType } = task;
    const icon =
      transferType === TransferDirection.LOCAL_TO_REMOTE ? 'cloud-upload' : 'cloud-download';
    app.sftpBarItem.showMsg(`$(${icon}) ${path.basename(localFsPath)}`, simplifyPath(localFsPath));
    transferEventEmitter.fire({ type: 'start', task });
  });
  service.onProgressTransfer(task => {
    updateTransferProgress();
    transferEventEmitter.fire({ type: 'progress', task });
  });
  service.afterTransfer((error, task) => {
    const { localFsPath } = task;
    const filename = path.basename(localFsPath);
    const filepath = simplifyPath(localFsPath);
    if (task.isCancelled()) {
      logger.info(`cancel transfer ${task.describe()}`);
      app.sftpBarItem.showMsg(
        `$(circle-slash) ${filename}`,
        l10n.t('Cancelled: {0}', filepath),
        2000 * 2
      );
    } else if (error) {
      reportTransferFailure(error, `when ${task.describe()}`);
      app.sftpBarItem.showMsg(`$(error) ${filename}`, l10n.t('Failed: {0}', filepath), 2000 * 2);
    } else {
      logger.info(task.describe());
      app.sftpBarItem.showMsg(`$(check) ${filename}`, l10n.t('Done: {0}', filepath), 2000 * 2);
    }
    doneTransferCount++;
    updateTransferProgress();
    transferEventEmitter.fire({ type: 'done', task, error });
  });
  updateAvailableProfiles();

  return service;
}

export function getFileService(uri: Uri): FileService {
  let fileService;
  if (UResource.isRemote(uri)) {
    const remoteRoot = app.remoteExplorer.findRoot(uri);
    if (remoteRoot) {
      fileService = remoteRoot.explorerContext.fileService;
    }
  } else {
    fileService = serviceManager.findPrefix(normalizePathForTrie(uri.fsPath));
  }

  return fileService;
}

export function disposeFileService(fileService: FileService) {
  serviceManager.remove(fileService.baseDir);
  fileService.dispose();
  updateAvailableProfiles();
}

export function findAllFileService(predictor: (x: FileService) => boolean): FileService[] {
  if (serviceManager === undefined) {
    return [];
  }

  return getAllFileService().filter(predictor);
}

export function getAllFileService(): FileService[] {
  if (serviceManager === undefined) {
    return [];
  }

  return serviceManager.getAllValues();
}

export function getRunningTransformTasks(): TransferTask[] {
  return getAllFileService().reduce<TransferTask[]>((acc, fileService) => {
    return acc.concat(fileService.getPendingTransferTasks());
  }, []);
}
