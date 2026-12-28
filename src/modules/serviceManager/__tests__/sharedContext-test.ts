import * as path from 'path';

const mockShowWarningMessage = jest.fn();
jest.mock('../../../host', () => ({
  getActiveTextEditor: () => undefined,
  showErrorMessage: jest.fn(),
  showWarningMessage: (...args: any[]) => mockShowWarningMessage(...args),
  pathRelativeToWorkspace: (fsPath: string) => fsPath,
  getUserSetting: () => ({ get: () => false }),
}));
jest.mock('../../../app', () => ({
  __esModule: true,
  default: { state: {}, fsCache: new Map(), sftpBarItem: {}, transferBarItem: {} },
}));
jest.mock('../../../logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../ui/output', () => ({ show: jest.fn(), print: jest.fn() }));
jest.mock('../../fileWatcher', () => ({
  __esModule: true,
  default: { create: jest.fn(), dispose: jest.fn() },
}));

import logger from '../../../logger';
import { createFileService, disposeFileService, getAllFileService } from '..';

const WORKSPACE = path.resolve('/workspace');

function create(name: string | undefined, context?: string) {
  return createFileService(
    { name, context, host: 'host-' + name, protocol: 'sftp', remotePath: '/' },
    WORKSPACE
  );
}

describe('configs sharing a context', () => {
  beforeEach(() => {
    getAllFileService().forEach(disposeFileService);
    jest.clearAllMocks();
  });

  it('names the ignored and the active config', () => {
    create('dev', 'same');
    create('prod', './same/');

    expect(getAllFileService().map(service => service.name)).toEqual(['prod']);
    expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
    const message = mockShowWarningMessage.mock.calls[0][0];
    expect(message).toContain('"dev" is ignored because "prod"');
  });

  it('falls back to the host for a config without a name', () => {
    create(undefined, 'unnamed');
    create('prod', 'unnamed');

    expect(mockShowWarningMessage.mock.calls[0][0]).toContain('"host-undefined" is ignored');
  });

  it('notifies once per folder across reloads, but always logs', () => {
    for (let i = 0; i < 2; i++) {
      getAllFileService().forEach(disposeFileService);
      create('dev', 'reloaded');
      create('prod', 'reloaded');
    }

    expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('stays quiet for different, nested or reloaded folders', () => {
    create('root');
    create('build', 'build');
    create('nested', 'build/css');
    disposeFileService(create('reload', 'src'));
    create('reload', 'src');

    expect(mockShowWarningMessage).not.toHaveBeenCalled();
    expect(getAllFileService()).toHaveLength(4);
  });
});
