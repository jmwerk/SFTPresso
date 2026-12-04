import * as path from 'path';
import { l10n, ProgressLocation, Uri, window, workspace } from 'vscode';
import app from '../../app';
import StatusBarItem from '../../ui/statusBarItem';
import { FileEntry, TransferTask } from '../../core';
import { createBackupHook } from '../../core/backup';
import { ContentHasher, createContentHasher } from '../../core/contentHash';
import logger from '../../logger';
import { refreshRemoteExplorer } from '../shared';
import createFileHandler, { FileHandlerContext } from '../createFileHandler';
import { confirmSyncOrProceed } from '../syncPreview';
import { diff } from '../diff';
import { confirmUpload, updateBaselineAfterTransfer } from './conflictCheck';
import {
  transfer,
  sync,
  TransferOption,
  SyncOption,
  TransferDirection,
  SkippedEntry,
} from './transfer';
import { claimWatcherSuppression } from '../../modules/watcherSuppression';
import { onTransferEvent } from '../../modules/serviceManager';
import { reportUploadBatch } from '../../modules/afterUpload';
import * as output from '../../ui/output';
import { getManualUploadOutcome } from './manualUploadOutcome';

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

/**
 * Make maxFileSize skips visible after the fact.
 *
 * Skipped files never enter the transfer queue, so with no report a batch
 * transfer of a project with one stray oversized file would just look done --
 * one file quietly missing, no error, nothing in the log a user would think
 * to check. A transient toast here just adds to notification noise the user
 * has to keep up with in real time; the status bar warn icon persists until
 * they open the output panel, so it can't be missed by looking away.
 */
function reportSkipped(label: string, skipped: SkippedEntry[]): void {
  if (skipped.length === 0) {
    return;
  }

  skipped.forEach(entry =>
    logger.info(`${label} skipped ${entry.fsPath} (${formatSize(entry.size)}, over maxFileSize)`)
  );
  const largest = skipped.reduce((a, b) => (b.size > a.size ? b : a));
  logger.info(
    `${label}: skipped ${skipped.length} oversized` +
      ` ${skipped.length === 1 ? 'file' : 'files'}` +
      ` (largest: ${largest.fsPath}, ${formatSize(largest.size)})`
  );
  app.sftpBarItem.updateStatus(StatusBarItem.Status.warn);
}

/**
 * Make a sync's deletions visible after the fact.
 *
 * `sync()` has always returned what it removed and nobody looked at it, so a
 * sync run with `syncConfirm` off deleted files with no trace anywhere. Same
 * reasoning as reportSkipped: a persistent status bar indicator survives the
 * user looking away better than a toast that auto-dismisses.
 */
function reportDeletions(label: string, deleted: FileEntry[]): void {
  if (deleted.length === 0) {
    return;
  }

  deleted.forEach(entry => logger.info(`${label} deleted ${entry.fspath}`));
  logger.info(
    `${label}: deleted ${deleted.length} extraneous ${deleted.length === 1 ? 'entry' : 'entries'}`
  );
  app.sftpBarItem.updateStatus(StatusBarItem.Status.warn);
}

/**
 * Give bulk transfers (folder/project uploads & downloads, sync) a visible,
 * cancellable progress notification instead of only the status bar spinner --
 * those give no count, no ETA, and no way to stop a large batch without
 * digging into the Transfers view. `scheduler` here is only ever stopped,
 * never read from, so any object with that shape works.
 */
async function withTransferProgress<T>(
  title: string,
  scheduler: { stop(): void },
  body: (trackTask: (task: TransferTask) => void) => Promise<T>,
  showBytes = false
): Promise<T> {
  return window.withProgress(
    { location: ProgressLocation.Notification, title, cancellable: true },
    async (progress, cancelToken) => {
      const batchTasks = new Set<TransferTask>();
      let completed = 0;
      let failed = 0;

      const eventSub = onTransferEvent(({ type, task, error }) => {
        if (!batchTasks.has(task)) {
          return;
        }
        if (showBytes && type === 'progress') {
          const bytes = formatSize(task.transferredBytes);
          progress.report({
            message:
              task.totalBytes === undefined
                ? l10n.t('{0} transferred', bytes)
                : l10n.t('{0} / {1}', bytes, formatSize(task.totalBytes)),
          });
        }
        if (type !== 'done') {
          return;
        }
        completed++;
        if (error && !task.isCancelled()) {
          failed++;
        }
        // batchTasks.size keeps growing while the walk is still discovering
        // files, so this is a live count rather than a percentage of a known
        // total -- there's no total until the walk finishes.
        progress.report({
          message:
            failed > 0
              ? l10n.t('{0}/{1} files — {2} failed', completed, batchTasks.size, failed)
              : l10n.t('{0}/{1} files', completed, batchTasks.size),
        });
      });
      const cancelSub = cancelToken.onCancellationRequested(() => scheduler.stop());

      try {
        return await body(task => batchTasks.add(task));
      } finally {
        eventSub.dispose();
        cancelSub.dispose();
      }
    }
  );
}

/**
 * Count how a batch's uploads ended, for afterUpload. Only local -> remote tasks
 * count: in a two-way sync the downloads don't change the server.
 */
function trackUploads() {
  const tasks = new Set<TransferTask>();
  let uploaded = 0;
  let failed = 0;
  let cancelled = 0;
  const sub = onTransferEvent(({ type, task, error }) => {
    if (type !== 'done' || !tasks.has(task)) {
      return;
    }
    if (task.isCancelled()) {
      cancelled++;
    } else if (error) {
      failed++;
    } else {
      uploaded++;
    }
  });
  return {
    track(task: TransferTask) {
      if (task.transferType === TransferDirection.LOCAL_TO_REMOTE) {
        tasks.add(task);
      }
    },
    finish() {
      sub.dispose();
      return { uploaded, failed, cancelled, scheduled: tasks.size };
    },
  };
}

function createTransferHandle(
  direction: TransferDirection,
  progressTitle?: (ctx: FileHandlerContext) => string
) {
  return async function handle(this: FileHandlerContext, option) {
    // Stale-remote guard (gated by conflictCheck). Anything but "proceed"
    // leaves the remote untouched.
    if (direction === TransferDirection.LOCAL_TO_REMOTE) {
      const decision = await confirmUpload(this);
      if (decision === 'diff') {
        await diff(this);
        return;
      }
      if (decision === 'cancel') {
        return;
      }
    }

    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const manualFeedback =
      direction === TransferDirection.LOCAL_TO_REMOTE &&
      option.manualFeedback &&
      !option.automatic &&
      workspace
        .getConfiguration('sftp', Uri.file(localFsPath))
        .get<boolean>('showManualUploadNotifications', false);
    // Claim before any local write begins. This common path covers Download,
    // Edit in Local, download-on-open, and folder downloads.
    const releaseWatcherClaim =
      direction === TransferDirection.REMOTE_TO_LOCAL
        ? claimWatcherSuppression(localFsPath)
        : undefined;
    const scheduler = this.fileService.createTransferScheduler(
      this.config.concurrency,
      this.config.retry,
      this.config.stallTimeout,
      this.config
    );
    // cancelling stops the scan too, not just the tasks already queued
    const skipped: SkippedEntry[] = [];
    const walkOption = {
      walkConcurrency: this.config.concurrency,
      token: { isCancelled: () => scheduler.isStopped() },
      skipped,
    };
    let transferConfig;
    const uploads = trackUploads();
    // a batch that threw (lost connection, cancelled walk) counts as failed
    let completed = false;
    const queue = (t: TransferTask) => {
      uploads.track(t);
      scheduler.add(t);
    };

    if (direction === TransferDirection.REMOTE_TO_LOCAL) {
      transferConfig = {
        ...walkOption,
        srcFsPath: remoteFsPath,
        srcFs: remoteFs,
        targetFsPath: localFsPath,
        targetFs: localFs,
        transferOption: option,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
      };
    } else {
      option.beforeOverwrite = createBackupHook(this.config, this.fileService.baseDir);
      transferConfig = {
        ...walkOption,
        srcFsPath: localFsPath,
        srcFs: localFs,
        targetFsPath: remoteFsPath,
        targetFs: remoteFs,
        transferOption: option,
        filePerm: this.config.filePerm,
        dirPerm: this.config.dirPerm,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
      };
    }
    try {
      if (progressTitle || manualFeedback) {
        await withTransferProgress(
          progressTitle?.(this) ?? l10n.t('SFTP: uploading {0}', path.basename(localFsPath)),
          scheduler,
          async trackTask => {
            await transfer(transferConfig, t => {
              trackTask(t);
              queue(t);
            });
            await scheduler.run();
          },
          Boolean(manualFeedback)
        );
      } else {
        await transfer(transferConfig, queue);
        await scheduler.run();
      }
      completed = true;
    } finally {
      releaseWatcherClaim?.();
      const { uploaded, failed, cancelled, scheduled } = uploads.finish();
      if (direction === TransferDirection.LOCAL_TO_REMOTE) {
        reportUploadBatch(this.fileService, this.config, {
          changed: uploaded,
          failed: completed ? failed : failed + 1,
          automatic: Boolean(option.automatic),
        });
      }
      if (manualFeedback) {
        const outcome = getManualUploadOutcome({
          completed,
          uploaded,
          failed,
          cancelled,
          scheduled,
          stopped: scheduler.isStopped(),
          skipped: skipped.length,
        });
        const filename = path.basename(localFsPath);
        const showLog = l10n.t('Show Log');
        // Failures already have an error notification from the service manager
        // (or the command error handler), so don't produce a duplicate toast.
        if (outcome === 'uploaded') {
          const message =
            uploaded === 1
              ? l10n.t('SFTP: uploaded {0}', filename)
              : l10n.t('SFTP: uploaded {0} files', uploaded);
          void window.showInformationMessage(message, showLog).then(choice => {
            if (choice === showLog) {
              output.show();
            }
          });
        } else if (outcome === 'cancelled') {
          void window.showInformationMessage(l10n.t('SFTP: upload cancelled ({0})', filename));
        } else if (outcome === 'skipped') {
          void window.showWarningMessage(l10n.t('SFTP: no complete upload for {0}', filename));
        }
      }
    }
    reportSkipped(direction === TransferDirection.LOCAL_TO_REMOTE ? 'Upload' : 'Download', skipped);

    // Both directions leave us with a known-good remote to compare against next
    // time — a download is what establishes the baseline for later uploads.
    await updateBaselineAfterTransfer(this);
  };
}

const uploadHandle = createTransferHandle(TransferDirection.LOCAL_TO_REMOTE);
const downloadHandle = createTransferHandle(TransferDirection.REMOTE_TO_LOCAL);
// Folder/project transfers can run long enough to need visible progress and a
// way to cancel -- single-file transfers finish too fast for that to be
// anything but noise by default; manual single-file uploads can opt in.
const uploadFolderHandle = createTransferHandle(TransferDirection.LOCAL_TO_REMOTE, ctx =>
  l10n.t('SFTP: uploading {0}', path.basename(ctx.target.localFsPath))
);
const downloadFolderHandle = createTransferHandle(TransferDirection.REMOTE_TO_LOCAL, ctx =>
  l10n.t('SFTP: downloading {0}', path.basename(ctx.target.localFsPath))
);

// The preview's progress notification is gone once it is answered.
function detachProgress(hasher: ContentHasher | undefined): void {
  if (hasher) {
    hasher.onProgress(undefined);
  }
}

export const sync2Remote = createFileHandler<SyncOption>({
  name: 'sync local ➞ remote',
  async handle(option) {
    // Dry-run preview + confirmation (gated by syncConfirm). Cancelling here
    // leaves everything untouched.
    // One hasher for the preview and the sync, so a content compare reads
    // each file once. Undefined unless compareMode is "content".
    const hasher = createContentHasher(this.config);
    if (!(await confirmSyncOrProceed(this, TransferDirection.LOCAL_TO_REMOTE, option, hasher))) {
      return;
    }
    detachProgress(hasher);
    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const scheduler = this.fileService.createTransferScheduler(
      this.config.concurrency,
      this.config.retry,
      this.config.stallTimeout,
      this.config
    );
    // Attach filePerm and dirPerm to transferOption
    option.filePerm = this.config.filePerm;
    option.dirPerm = this.config.dirPerm;
    option.beforeOverwrite = createBackupHook(this.config, this.fileService.baseDir);
    const skipped: SkippedEntry[] = [];
    const uploads = trackUploads();
    let deleted: FileEntry[] = [];
    let completed = false;
    try {
      deleted = await withTransferProgress(
        l10n.t('SFTP: sync local → remote ({0})', path.basename(localFsPath)),
        scheduler,
        async trackTask => {
          const result = await sync(
            {
              srcFsPath: localFsPath,
              srcFs: localFs,
              targetFsPath: remoteFsPath,
              targetFs: remoteFs,
              transferOption: option,
              transferDirection: TransferDirection.LOCAL_TO_REMOTE,
              walkConcurrency: this.config.concurrency,
              token: { isCancelled: () => scheduler.isStopped() },
              skipped,
              hasher,
            },
            t => {
              trackTask(t);
              uploads.track(t);
              scheduler.add(t);
            }
          );
          await scheduler.run();
          return result;
        }
      );
      completed = true;
    } finally {
      const { uploaded, failed } = uploads.finish();
      reportUploadBatch(this.fileService, this.config, {
        changed: uploaded + deleted.length,
        failed: completed ? failed : failed + 1,
        automatic: false,
      });
    }
    reportDeletions('Sync Local → Remote', deleted);
    reportSkipped('Sync Local → Remote', skipped);
  },
  transformOption() {
    const config = this.config;
    const syncOption = config.syncOption || {};
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
      delete: syncOption.delete,
      skipCreate: syncOption.skipCreate,
      ignoreExisting: syncOption.ignoreExisting,
      update: syncOption.update,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, true);
  },
});

export const sync2Local = createFileHandler<SyncOption>({
  name: 'sync remote ➞ local',
  async handle(option) {
    // Dry-run preview + confirmation (gated by syncConfirm). Cancelling here
    // leaves everything untouched.
    // One hasher for the preview and the sync, so a content compare reads
    // each file once. Undefined unless compareMode is "content".
    const hasher = createContentHasher(this.config);
    if (!(await confirmSyncOrProceed(this, TransferDirection.REMOTE_TO_LOCAL, option, hasher))) {
      return;
    }
    detachProgress(hasher);
    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    // Claim before any local write begins, same as a plain download -- this
    // writes an arbitrary number of local files exactly like a folder
    // download does, and is just as able to echo back through the watcher as
    // a spurious upload/delete without it.
    const releaseWatcherClaim = claimWatcherSuppression(localFsPath);
    const scheduler = this.fileService.createTransferScheduler(
      this.config.concurrency,
      this.config.retry,
      this.config.stallTimeout,
      this.config
    );
    const skipped: SkippedEntry[] = [];
    let deleted: FileEntry[];
    try {
      deleted = await withTransferProgress(
        l10n.t('SFTP: sync remote → local ({0})', path.basename(localFsPath)),
        scheduler,
        async trackTask => {
          const result = await sync(
            {
              srcFsPath: remoteFsPath,
              srcFs: remoteFs,
              targetFsPath: localFsPath,
              targetFs: localFs,
              transferOption: option,
              transferDirection: TransferDirection.REMOTE_TO_LOCAL,
              walkConcurrency: this.config.concurrency,
              token: { isCancelled: () => scheduler.isStopped() },
              skipped,
              hasher,
            },
            t => {
              trackTask(t);
              scheduler.add(t);
            }
          );
          await scheduler.run();
          return result;
        }
      );
    } finally {
      releaseWatcherClaim();
    }
    reportDeletions('Sync Remote → Local', deleted);
    reportSkipped('Sync Remote → Local', skipped);
  },
  transformOption() {
    const config = this.config;
    const syncOption = config.syncOption || {};
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
      delete: syncOption.delete,
      skipCreate: syncOption.skipCreate,
      ignoreExisting: syncOption.ignoreExisting,
      update: syncOption.update,
    };
  },
});

export const upload = createFileHandler<TransferOption>({
  name: 'upload',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, this.fileService);
  },
});

export const uploadFile = createFileHandler<TransferOption>({
  name: 'upload file',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, false);
  },
});

export const uploadFolder = createFileHandler<TransferOption>({
  name: 'upload folder',
  handle: uploadFolderHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, true);
  },
});

export const download = createFileHandler<TransferOption>({
  name: 'download',
  handle: downloadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
    };
  },
});

export const downloadFile = createFileHandler<TransferOption>({
  name: 'download file',
  handle: downloadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
    };
  },
});

export const downloadFolder = createFileHandler<TransferOption>({
  name: 'download folder',
  handle: downloadFolderHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      maxFileSize: config.maxFileSize,
      transferMode: config.transferMode,
      batchConcurrency: config.concurrency,
    };
  },
});
