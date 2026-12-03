'use strict';
// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import app from './app';
import initCommands from './initCommands';
import { reportError } from './helper';
import logger from './logger';
import fileActivityMonitor from './modules/fileActivityMonitor';
import { tryLoadConfigs } from './modules/config';
import {
  getAllFileService,
  createFileService,
  disposeFileService,
  refreshUploadOnSaveState,
} from './modules/serviceManager';
import { getWorkspaceFolders, setContextValue } from './host';
import RemoteExplorer from './modules/remoteExplorer';
import TransferView from './modules/transferView';
import TestConnectionCodeLensProvider from './modules/testConnectionCodeLensProvider';
import { CONGIF_FILENAME } from './constants';
import { setManagedStorePath } from './core/remote-client/hostKeyStore';
import { checkForLegacyExtensions } from './modules/legacyExtensionCheck';

async function setupWorkspaceFolder(dir) {
  // one folder's broken sftp.json must not keep the other folders from loading
  try {
    const configs = await tryLoadConfigs(dir);
    configs.forEach(config => {
      createFileService(config, dir);
    });
  } catch (error) {
    reportError(error);
  }
}

// The connections the current configs (under the active profile) would use.
function activeConnectionIds(): Set<string> {
  const ids = new Set<string>();
  getAllFileService().forEach(service => {
    try {
      ids.add(service.getConnectionId());
    } catch {
      // an invalid config has no connection to report on
    }
  });
  return ids;
}

function setup(workspaceFolders: readonly vscode.WorkspaceFolder[]) {
  fileActivityMonitor.init();
  const pendingInits = workspaceFolders.map(folder => setupWorkspaceFolder(folder.uri.fsPath));

  return Promise.all(pendingInits);
}

// this method is called when your extension is activated
// your extension is activated the very first time the command is executed
export async function activate(context: vscode.ExtensionContext) {
  app.vscodeContext = context;

  // Host keys accepted here are written to a known_hosts file of our own rather
  // than to the user's ~/.ssh/known_hosts, which belongs to their ssh client.
  // Same format, so it stays readable with the usual tools.
  setManagedStorePath(vscode.Uri.joinPath(context.globalStorageUri, 'known_hosts').fsPath);

  try {
    initCommands(context);
  } catch (error) {
    reportError(error, 'initCommands');
  }

  try {
    checkForLegacyExtensions(context);
  } catch (error) {
    reportError(error, 'checkForLegacyExtensions');
  }

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      { pattern: `**/.vscode/${CONGIF_FILENAME}` },
      new TestConnectionCodeLensProvider()
    )
  );

  const workspaceFolders = getWorkspaceFolders();
  if (!workspaceFolders) {
    return;
  }

  setContextValue('enabled', true);
  app.sftpBarItem.show();
  app.connectionBarItem.show();
  app.connectionBarItem.setRelevance(id => activeConnectionIds().has(id));
  context.subscriptions.push(app.connectionBarItem, app.uploadOnSaveBarItem);
  let lastProfile = app.state.profile;
  app.state.subscribe(state => {
    setContextValue('hasProfiles', state.availableProfiles.length > 0);
    app.uploadOnSaveBarItem.update(state.uploadOnSave);
    if (state.profile !== lastProfile) {
      lastProfile = state.profile;
      logger.info(`Using profile: ${state.profile ?? '(none)'}`);
      // the active profile decides which config a service resolves to
      getAllFileService().forEach(service => {
        service.invalidateConfigCache();
        // ...including its watcher settings, which are otherwise resolved once
        // at creation and never revisited
        service.reloadWatcher();
      });
    }

    const currentText = app.sftpBarItem.getText();
    // current is showing profile
    if (currentText.startsWith('SFTP')) {
      app.sftpBarItem.reset();
    }
    app.connectionBarItem.refresh();
    if (app.remoteExplorer) {
      app.remoteExplorer.setProfiles(state.profile, state.availableProfiles);
      app.remoteExplorer.refresh();
    }
  });
  // sftp.enabled is already set, so the views are visible: give them their providers before
  // loading configs, or a failed load leaves "no data provider registered" until a reload
  try {
    app.remoteExplorer = new RemoteExplorer(context);
    app.transferView = new TransferView(context);
  } catch (error) {
    reportError(error, 'views');
  }

  try {
    await setup(workspaceFolders);
    refreshUploadOnSaveState();
  } catch (error) {
    reportError(error);
  }

  if (app.remoteExplorer) {
    app.remoteExplorer.setProfiles(app.state.profile, app.state.availableProfiles);
    // the tree may have rendered before any service existed
    app.remoteExplorer.refresh();
  }
}

export function deactivate() {
  fileActivityMonitor.destory();
  getAllFileService().forEach(disposeFileService);
}
