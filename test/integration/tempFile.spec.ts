import * as fs from 'fs';
import * as os from 'os';
import * as nodePath from 'path';
import { Readable } from 'stream';

// Cancelling an upload against real servers: basic-ftp closes the connection when
// an upload is aborted, so only a real client shows whether the temp file goes away.
jest.mock('../../src/app', () => ({
  __esModule: true,
  default: { fsCache: new Map(), state: {} },
}));
jest.mock('../../src/core/remoteFs', () => ({
  createRemoteIfNoneExist: jest.fn(),
  removeRemoteFs: jest.fn(),
}));

import upath from '../../src/core/upath';
import localFs from '../../src/core/localFs';
import FileService from '../../src/core/fileService';
import { FileType } from '../../src/core/fs/fileSystem';
import TransferTask, { TransferDirection } from '../../src/core/transferTask';
import { connectSftp, uniqueDir as uniqueSshDir } from './sshHelpers';
import { connectFs, uniqueDir as uniqueFtpDir, PUREFTPD_TLS, VSFTPD } from './helpers';

const SIZE = 16 * 1024 * 1024;

const SERVERS = [
  { name: 'OpenSSH, stream', connect: () => connectSftp(), dir: uniqueSshDir, mode: 'stream' },
  { name: 'OpenSSH, parallel', connect: () => connectSftp(), dir: uniqueSshDir, mode: 'parallel' },
  ...[VSFTPD, PUREFTPD_TLS].map(server => ({
    name: server.name,
    connect: () => connectFs(server),
    dir: () => uniqueFtpDir(server),
    mode: 'stream',
  })),
];

describe.each(SERVERS)('cancelled useTempFile upload — $name', server => {
  let localRoot: string;

  beforeAll(() => {
    localRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'sftpresso-it-'));
  });

  afterAll(() => {
    fs.rmSync(localRoot, { recursive: true, force: true });
  });

  test('leaves the old file and no temp file', async () => {
    const connections: { end(): void }[] = [];
    const connect = async () => {
      const connection = await server.connect();
      connections.push(connection);
      return connection;
    };
    const local = nodePath.join(localRoot, 'a.php');
    fs.writeFileSync(local, Buffer.alloc(SIZE, 'n'));
    const remoteFs = await connect();
    const dir = server.dir();
    await remoteFs.ensureDir(dir);
    await remoteFs.put(Readable.from([Buffer.from('old')]), upath.join(dir, 'a.php'));

    try {
      const task = new TransferTask(
        { fsPath: local, fileSystem: localFs },
        { fsPath: upath.join(dir, 'a.php'), fileSystem: remoteFs },
        {
          fileType: FileType.File,
          transferDirection: TransferDirection.LOCAL_TO_REMOTE,
          transferOption: {
            perserveTargetMode: false,
            size: SIZE,
            useTempFile: true,
            transferMode: server.mode,
          } as any,
        }
      );
      const service = new FileService('/ws', '/ws', {} as any);
      jest.spyOn(service, 'getRemoteFileSystem').mockImplementation(connect as any);
      service.onProgressTransfer(() => task.cancel());
      const cleanup = jest.spyOn(task, 'removeLeftoverTempFile');
      const scheduler = service.createTransferScheduler(1, undefined, 0, {} as any);
      scheduler.add(task);
      await scheduler.run();
      await cleanup.mock.results[0].value;

      expect(task.isCancelled()).toBe(true);
      const checkFs = await connect();
      const entries = await checkFs.list(dir);
      expect(entries.map(entry => [entry.name, entry.size])).toEqual([['a.php', 3]]);
      await checkFs.rmdir(dir, true);
    } finally {
      connections.forEach(connection => connection.end());
    }
  });
});
