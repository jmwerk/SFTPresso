import { Readable } from 'stream';
import TransferTask, { TransferDirection } from '../transferTask';
import { FileType } from '../fs';

const TARGET = '/remote/a.php';

type Step = 'get' | 'put' | 'putFromFile' | 'rename' | 'renameAtomic';

function setup(option: Record<string, any> = {}) {
  const files = new Map<string, string>([[TARGET, 'old']]);
  const failing = new Set<Step>();
  const openHandles = new Set<object>();
  const failIf = (step: Step) => {
    if (failing.has(step)) {
      throw new Error(`${step} failed`);
    }
  };
  const move = async (from: string, to: string) => {
    files.set(to, files.get(from)!);
    files.delete(from);
  };

  const targetFs: any = {
    supportsParallelTransfer: () => option.transferMode === 'parallel',
    open: async (path: string, flags: string) => {
      // settle later than a source that fails right away
      await new Promise(resolve => setTimeout(resolve, 5));
      if (flags === 'w') {
        files.set(path, '');
      } else if (!files.has(path)) {
        throw new Error('No such file');
      }
      const handle = { path };
      openHandles.add(handle);
      return handle;
    },
    close: async (handle: object) => {
      openHandles.delete(handle);
    },
    fstat: async () => ({ mode: 0o644 }),
    put: async (_input: Readable, path: string) => {
      files.set(path, 'partial');
      failIf('put');
      files.set(path, 'new');
    },
    putFromFile: async (_src: string, path: string) => {
      files.set(path, 'partial');
      failIf('putFromFile');
      files.set(path, 'new');
    },
    unlink: jest.fn(async (path: string) => {
      if (!files.delete(path)) {
        throw new Error('No such file');
      }
    }),
    rename: async (from: string, to: string) => {
      failIf('rename');
      await move(from, to);
    },
    renameAtomic: async (from: string, to: string) => {
      failIf('renameAtomic');
      await move(from, to);
    },
  };
  const srcFs: any = {
    get: async () => {
      failIf('get');
      return Readable.from(['new']);
    },
  };
  const createTask = () =>
    new TransferTask(
      { fsPath: '/local/a.php', fileSystem: srcFs },
      { fsPath: TARGET, fileSystem: targetFs },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        transferOption: { useTempFile: true, transferMode: 'stream', ...option } as any,
      }
    );
  const tempFiles = () => Array.from(files.keys()).filter(path => path !== TARGET);

  return { files, failing, openHandles, targetFs, createTask, tempFiles };
}

describe('TransferTask temp file', () => {
  it.each([true, false])('replaces the target (perserveTargetMode: %s)', async preserve => {
    const { files, openHandles, createTask } = setup({ perserveTargetMode: preserve });

    await createTask().run();

    expect(Array.from(files)).toEqual([[TARGET, 'new']]);
    expect(openHandles.size).toBe(0);
  });

  it.each([true, false])(
    'cleans up when the source cannot be read (perserveTargetMode: %s)',
    async preserve => {
      const { files, failing, openHandles, createTask } = setup({ perserveTargetMode: preserve });
      failing.add('get');

      await expect(createTask().run()).rejects.toThrow('get failed');

      expect(Array.from(files)).toEqual([[TARGET, 'old']]);
      expect(openHandles.size).toBe(0);
    }
  );

  it.each<[string, Step[], Record<string, any>]>([
    ['the upload fails', ['put'], {}],
    ['the atomic rename fails', ['renameAtomic'], { openSsh: true }],
    ['the parallel and stream uploads fail', ['putFromFile', 'put'], { transferMode: 'parallel' }],
  ])('removes the temp file and leaves the target when %s', async (_, steps, option) => {
    const { files, failing, openHandles, createTask } = setup(option);
    steps.forEach(step => failing.add(step));

    await expect(createTask().run()).rejects.toThrow('failed');

    expect(Array.from(files)).toEqual([[TARGET, 'old']]);
    expect(openHandles.size).toBe(0);
  });

  it('keeps the temp file when the target is already gone', async () => {
    const { files, failing, createTask, tempFiles } = setup();
    failing.add('rename');

    await expect(createTask().run()).rejects.toThrow('rename failed');

    expect(files.has(TARGET)).toBe(false);
    expect(tempFiles()).toHaveLength(1);
    expect(files.get(tempFiles()[0])).toBe('new');
  });

  it('reuses the temp name on a retry but not for another task', async () => {
    const { failing, createTask, tempFiles } = setup();
    failing.add('rename');
    const task = createTask();
    await expect(task.run()).rejects.toThrow();
    task.reset();
    await expect(task.run()).rejects.toThrow();
    expect(tempFiles()).toHaveLength(1);

    await expect(createTask().run()).rejects.toThrow();
    expect(tempFiles()).toHaveLength(2);
  });

  it("does not delete a retry's temp file from a late cleanup", async () => {
    const { failing, targetFs, createTask } = setup();
    const task = createTask();
    let finishClose!: () => void;
    const closing = new Promise<void>(closeStarted => {
      targetFs.close = () => {
        closeStarted();
        return new Promise<void>(resolve => (finishClose = resolve));
      };
    });
    failing.add('put');
    const firstRun = task.run();
    firstRun.catch(() => undefined);
    await closing;
    const finishFirstClose = finishClose;

    // the retry starts while the first attempt is still closing its handle
    failing.clear();
    targetFs.close = async () => undefined;
    task.reset();
    const retry = task.run();
    finishFirstClose();
    await expect(firstRun).rejects.toThrow('put failed');
    expect(targetFs.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/\.new$/));
    await retry;
  });

  it('removes over a new connection what a dropped one left behind', async () => {
    const { files, failing, targetFs, createTask, tempFiles } = setup();
    failing.add('put');
    const { unlink } = targetFs;
    targetFs.unlink = async () => {
      throw new Error('Client is closed');
    };
    const task = createTask();
    await expect(task.run()).rejects.toThrow('put failed');
    expect(tempFiles()).toHaveLength(1);

    await task.removeLeftoverTempFile(async () => ({ ...targetFs, unlink }));

    expect(Array.from(files)).toEqual([[TARGET, 'old']]);
  });

  it.each<[string, Step[]]>([
    ['nothing is left', ['put']],
    ['the temp file must be kept', ['rename']],
    ['the upload succeeded', []],
  ])('does not reconnect when %s', async (_, steps) => {
    const { failing, createTask } = setup();
    steps.forEach(step => failing.add(step));
    const task = createTask();
    await task.run().catch(() => undefined);
    const connect = jest.fn();

    await task.removeLeftoverTempFile(connect);

    expect(connect).not.toHaveBeenCalled();
  });

  it('leaves the target alone when useTempFile is off', async () => {
    const { failing, targetFs, openHandles, createTask } = setup({ useTempFile: false });
    failing.add('put');

    await expect(createTask().run()).rejects.toThrow('put failed');

    expect(targetFs.unlink).not.toHaveBeenCalled();
    expect(openHandles.size).toBe(0);
  });
});
