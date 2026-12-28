import { randomBytes } from 'crypto';
import { Readable } from 'stream';
import { CancellationTokenSource, CancellationToken } from 'vscode';
import * as fileOperations from './fileBaseOperations';
import { FileSystem, FileType } from './fs';
import { Task } from './scheduler';
import logger from '../logger';

let taskId = 0;

let hasWarnedModifedTimePermission = false;

export enum TransferDirection {
  LOCAL_TO_REMOTE = 'local ➞ remote',
  REMOTE_TO_LOCAL = 'remote ➞ local',
}

interface FileHandle {
  fsPath: string;
  fileSystem: FileSystem;
}

export interface TransferOption {
  atime: number;
  mtime: number;
  mode?: number;
  filePerm?: number;
  dirPerm?: number;
  fallbackMode?: number;
  perserveTargetMode: boolean;
  useTempFile?: boolean;
  openSsh?: boolean;
  // total size of the file in bytes, used to render transfer progress.
  // undefined when unknown (progress then degrades to bytes-only).
  size?: number;
  // 'auto' (default) uses parallel-chunk transfer above PARALLEL_TRANSFER_THRESHOLD
  // when the remote filesystem supports it, 'parallel' forces it whenever
  // supported, 'stream' always uses the single-pipe path.
  transferMode?: 'auto' | 'parallel' | 'stream';
  // the batch's file-level concurrency (config.concurrency), used to scale
  // per-file chunk concurrency down so the two don't multiply into an
  // unbounded number of simultaneous outstanding requests.
  batchConcurrency?: number;
  // uploads only: awaited once before the first attempt touches the target (see
  // src/core/backup.ts); a rejection fails the task and the target is never written
  beforeOverwrite?: (targetFsPath: string, targetFs: FileSystem) => Promise<void>;
}

// files smaller than this transfer as a single stream even in 'auto' mode --
// below it, parallel-chunk setup cost (multiple open/read/write round trips)
// outweighs the latency win.
const PARALLEL_TRANSFER_THRESHOLD = 256 * 1024;

// upper bound on (per-file chunk concurrency) x (batch file concurrency), so
// a batch of several large files transferring in parallel can't multiply into
// an unbounded number of simultaneous outstanding requests against one
// connection.
const PARALLEL_CHUNK_BUDGET = 16;

// throttle progress reporting to ~2 updates/sec per task
const PROGRESS_REPORT_INTERVAL = 500;

// number of throttled samples kept for the bytesPerSecond rolling window
const PROGRESS_SAMPLE_WINDOW = 5;

// no bytes for this long and the UI calls the transfer stalled; independent of
// stallTimeout, which decides when to give up on it
export const STALL_DISPLAY_THRESHOLD = 5000;

interface ProgressSample {
  time: number;
  bytes: number;
}

// network/transport hiccups: the same transfer has a decent chance of working
// on a fresh connection
const RETRYABLE_ERROR_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTCONN']);

// the transfer would fail the same way however many times we run it
const FATAL_ERROR_CODES = new Set(['EACCES', 'ENOENT']);

// SFTP_STATUS_CODE.PERMISSION_DENIED from ssh2
const SFTP_PERMISSION_DENIED = 3;

const RETRYABLE_MESSAGES = [
  /no response from server/i,
  // ssh2 tears the channel down under us when the connection drops
  /channel (?:is )?(?:closed|open failure)/i,
];

const FATAL_MESSAGES = [/permission denied/i, /no such file/i];

// Whether `error` looks transient enough to be worth transferring again.
// Unknown errors are treated as fatal so we don't hammer a server that is
// telling us something we don't understand.
export function isRetryable(error: any): boolean {
  if (!error) {
    return false;
  }

  const code = error.code;
  if (typeof code === 'string') {
    if (FATAL_ERROR_CODES.has(code)) {
      return false;
    }
    if (RETRYABLE_ERROR_CODES.has(code)) {
      return true;
    }
  } else if (typeof code === 'number') {
    if (code === SFTP_PERMISSION_DENIED) {
      return false;
    }
    // FTP reply codes: 4xx is a transient negative reply, 5xx is permanent
    if (code >= 400 && code < 500) {
      return true;
    }
    if (code >= 500 && code < 600) {
      return false;
    }
  }

  const message = typeof error.message === 'string' ? error.message : String(error);
  if (FATAL_MESSAGES.some(pattern => pattern.test(message))) {
    return false;
  }
  return RETRYABLE_MESSAGES.some(pattern => pattern.test(message));
}

// Unlike Promise.all, rejects only after everything settled, so a handle that
// opens after a sibling failed is still seen by the caller's cleanup.
async function allSettledOrThrow(promises: Promise<unknown>[]) {
  const results = await Promise.allSettled(promises);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) {
    throw (failed as PromiseRejectedResult).reason;
  }
}

export default class TransferTask implements Task {
  readonly id: number;
  readonly fileType: FileType;
  private readonly _srcFsPath: string;
  private readonly _targetFsPath: string;
  private _srcFs: FileSystem;
  private _targetFs: FileSystem;
  private readonly _transferDirection: TransferDirection;
  private readonly _TransferOption: TransferOption;
  private _cancelTokenSource: CancellationTokenSource | undefined;
  private _handle: Readable;
  private _cancelled: boolean;
  // retries must not back up the half-written file a failed attempt left behind
  private _beforeOverwriteDone = false;
  // stable across retries, so a retry overwrites a leftover it couldn't delete
  private readonly _tempSuffix = `.${randomBytes(4).toString('hex')}.new`;
  // set once the live target may be gone: the temp file could be the only copy
  private _mustKeepTempFile = false;
  // temp file that still has to be deleted, unless the transfer completes
  private _leftoverTempFile: string | undefined;
  private _runCount = 0;
  // private _fileStatus: FileStatus;

  // how many times this task has been retried after a failure. Owned by the
  // transfer scheduler, which bumps it as it re-queues the task; reset() leaves
  // it alone so the retry budget survives a re-run.
  attempts: number = 0;

  // ms without a single byte moving before the transfer is given up on, or 0 to
  // wait indefinitely. Set by the scheduler from config, which is why reset()
  // leaves it alone -- it is policy, not per-run state.
  stallTimeout: number = 0;

  // armed while a transfer is running, poked by _reportProgress
  private _stallTimer: ReturnType<typeof setTimeout> | undefined;
  private _onStall: (() => void) | undefined;

  // progress state, read by the Transfers view
  transferredBytes: number = 0;
  readonly totalBytes: number | undefined;
  private _progressListener: (() => void) | undefined;
  private _lastProgressReportAt: number = 0;
  private _lastByteAt: number = 0;
  // rolling window of recent (timestamp, transferredBytes) samples, oldest first
  private _progressSamples: ProgressSample[] = [];

  constructor(
    src: FileHandle,
    target: FileHandle,
    option: {
      fileType: FileType;
      transferDirection: TransferDirection;
      transferOption: TransferOption;
    }
  ) {
    this.id = ++taskId;
    this._srcFsPath = src.fsPath;
    this._targetFsPath = target.fsPath;
    this._srcFs = src.fileSystem;
    this._targetFs = target.fileSystem;
    this._TransferOption = option.transferOption;
    this._transferDirection = option.transferDirection;
    this.fileType = option.fileType;
    this.totalBytes = option.transferOption.size;
  }

  // called by the scheduler wiring to receive throttled progress updates
  setProgressListener(listener: () => void) {
    this._progressListener = listener;
  }

  // Swaps in a freshly-resolved remote filesystem ahead of a retried attempt.
  // The connection pool may have evicted the instance this task was built
  // with; the retry path calls this after reconnecting and before re-queueing
  // so the retry doesn't run against the dead instance. Only the remote side
  // is ever pool-backed, so only it needs refreshing.
  refreshRemoteFs(fs: FileSystem) {
    if (this._transferDirection === TransferDirection.REMOTE_TO_LOCAL) {
      this._srcFs = fs;
    } else {
      this._targetFs = fs;
    }
  }

  // reset transient state so this task can be re-run (used by Retry)
  reset() {
    this._cancelled = false;
    this._handle = undefined as any;
    this.transferredBytes = 0;
    this._lastProgressReportAt = 0;
    this._lastByteAt = 0;
    this._progressSamples = [];
    if (this._cancelTokenSource) {
      this._cancelTokenSource.dispose();
    }
    this._cancelTokenSource = undefined;
  }

  private _reportProgress(transferred: number) {
    this.transferredBytes = transferred;
    this._lastByteAt = Date.now();
    // bytes are moving, so the connection is alive -- push the deadline out.
    // Deliberately outside the throttle below: the watchdog cares that data
    // arrived at all, not about the UI refresh rate.
    this._armStallTimer();
    if (!this._progressListener) {
      return;
    }
    const now = Date.now();
    if (now - this._lastProgressReportAt >= PROGRESS_REPORT_INTERVAL) {
      this._lastProgressReportAt = now;
      this._progressSamples.push({ time: now, bytes: transferred });
      if (this._progressSamples.length > PROGRESS_SAMPLE_WINDOW) {
        this._progressSamples.shift();
      }
      this._progressListener();
    }
  }

  // bytes started moving but nothing has arrived for a while
  get isStalled(): boolean {
    return (
      this._lastByteAt > 0 &&
      !this._cancelled &&
      Date.now() - this._lastByteAt >= STALL_DISPLAY_THRESHOLD
    );
  }

  // throughput over the current sample window, or undefined until at least
  // 2 throttled samples have been recorded (~1s into the transfer). A stalled
  // task reports 0 rather than the last window's rate, which would never update.
  get bytesPerSecond(): number | undefined {
    if (this.isStalled) {
      return 0;
    }
    if (this._progressSamples.length < 2) {
      return undefined;
    }
    const oldest = this._progressSamples[0];
    const newest = this._progressSamples[this._progressSamples.length - 1];
    const elapsedSeconds = (newest.time - oldest.time) / 1000;
    if (elapsedSeconds <= 0) {
      return undefined;
    }
    return (newest.bytes - oldest.bytes) / elapsedSeconds;
  }

  get localFsPath() {
    if (this._transferDirection === TransferDirection.REMOTE_TO_LOCAL) {
      return this._targetFsPath;
    } else {
      return this._srcFsPath;
    }
  }

  get srcFsPath() {
    return this._srcFsPath;
  }

  get targetFsPath() {
    return this._targetFsPath;
  }

  // single line so every entry in the output channel keeps its timestamp/level prefix
  describe(): string {
    return `${this._transferDirection} ${this._srcFsPath} -> ${this._targetFsPath}`;
  }

  get transferType() {
    return this._transferDirection;
  }

  get token(): CancellationToken {
    return this._ensureCancelTokenSource().token;
  }

  async run() {
    if (this._cancelled) {
      // cancelled while still queued, never started transferring
      return;
    }

    await this._runBeforeOverwrite();
    if (this._cancelled) {
      return;
    }

    if (this.stallTimeout > 0) {
      return this._withStallWatchdog(() => this._run());
    }
    return this._run();
  }

  private async _runBeforeOverwrite() {
    const hook = this._TransferOption.beforeOverwrite;
    if (
      !hook ||
      this._beforeOverwriteDone ||
      this._transferDirection !== TransferDirection.LOCAL_TO_REMOTE ||
      this.fileType !== FileType.File
    ) {
      return;
    }
    try {
      await hook(this._targetFsPath, this._targetFs);
    } catch (error) {
      // keep the code so a dropped connection is still retried
      throw Object.assign(
        new Error(`backup of ${this._targetFsPath} failed, not uploading: ${error.message}`),
        { code: error.code }
      );
    }
    this._beforeOverwriteDone = true;
  }

  // Fails a transfer that has stopped moving bytes, instead of waiting on it
  // for good. A connection the server has dropped without saying so answers
  // nothing and reports nothing, so there is no error to react to -- the only
  // signal is the absence of progress.
  private async _withStallWatchdog<T>(body: () => Promise<T>): Promise<T> {
    const stalled = new Promise<never>((_, reject) => {
      this._onStall = () => {
        // unblock whatever is waiting on the stream so the transfer unwinds
        // rather than sitting on a socket that will never answer
        if (this._handle) {
          FileSystem.abortReadableStream(this._handle);
        }
        // same for the parallel-chunk path, which has no stream to destroy --
        // its in-flight chunk I/O is raced against this same token instead
        if (this._cancelTokenSource) {
          this._cancelTokenSource.cancel();
        }
        reject(
          Object.assign(
            new Error(
              `transfer stalled: no data for ${this.stallTimeout}ms ` +
                `(${this.transferredBytes} bytes transferred)`
            ),
            // classified retryable, so the scheduler re-runs it like any other
            // dropped connection rather than reporting a hard failure
            { code: 'ETIMEDOUT' }
          )
        );
      };
    });

    this._armStallTimer();
    try {
      const work = body();
      // the watchdog aborts the stream, so `work` usually rejects too, just
      // after the race is already decided -- keep that from going unhandled
      work.catch(() => undefined);
      return await Promise.race([work, stalled]);
    } finally {
      this._clearStallTimer();
      this._onStall = undefined;
    }
  }

  private _armStallTimer() {
    if (!this._onStall || this.stallTimeout <= 0) {
      return;
    }
    this._clearStallTimer();
    this._stallTimer = setTimeout(() => this._onStall!(), this.stallTimeout);
  }

  private _clearStallTimer() {
    if (this._stallTimer) {
      clearTimeout(this._stallTimer);
      this._stallTimer = undefined;
    }
  }

  private async _run() {
    this._runCount += 1;
    const src = this._srcFsPath;
    const target = this._targetFsPath;
    const srcFs = this._srcFs;
    const targetFs = this._targetFs;
    switch (this.fileType) {
      case FileType.File:
        if (this._shouldUseParallelTransfer()) {
          try {
            await this._transferFileParallel();
          } catch (error) {
            // An explicit cancel or a stall both unblock the parallel path
            // through the same cancellation token, surfacing as this error --
            // neither should trigger a fresh attempt from in here, since the
            // stall race (see _withStallWatchdog) or the caller's cancel
            // handling already owns what happens next.
            if (this.isCancelled() || FileSystem.isAbortedError(error)) {
              throw error;
            }
            // a server that limits concurrent handles/requests, or anything
            // else specific to the parallel path, gets one retry as a plain
            // stream before this counts as a real failure. Safe to redo from
            // scratch: both paths open the upload target with a truncating
            // flag, so a partial parallel write is simply overwritten.
            logger.warn(
              `parallel transfer of ${src} failed (${error.message}), retrying as a single stream`
            );
            await this._transferFile();
          }
        } else {
          await this._transferFile();
        }
        break;
      case FileType.SymbolicLink:
        await fileOperations.transferSymlink(src, target, srcFs, targetFs, this._TransferOption);
        break;
      default:
        logger.warn(`Unsupported file type (type = ${this.fileType}). File ${src}`);
    }
  }

  cancel() {
    if (this._cancelled) {
      return;
    }
    this._cancelled = true;
    this._clearStallTimer();
    if (this._cancelTokenSource) {
      this._cancelTokenSource.cancel();
    }
    if (this._handle) {
      FileSystem.abortReadableStream(this._handle);
    }
  }

  isCancelled(): boolean {
    return this._cancelled;
  }

  dispose() {
    if (this._cancelTokenSource) {
      this._cancelTokenSource.dispose();
    }
  }

  private _ensureCancelTokenSource(): CancellationTokenSource {
    if (!this._cancelTokenSource) {
      this._cancelTokenSource = new CancellationTokenSource();
    }
    return this._cancelTokenSource;
  }

  private _shouldUseParallelTransfer(): boolean {
    const { transferMode, size } = this._TransferOption;
    if (transferMode === 'stream') {
      return false;
    }
    const remoteFs =
      this._transferDirection === TransferDirection.REMOTE_TO_LOCAL ? this._srcFs : this._targetFs;
    if (!remoteFs.supportsParallelTransfer()) {
      return false;
    }
    if (transferMode === 'parallel') {
      return true;
    }
    return typeof size === 'number' && size >= PARALLEL_TRANSFER_THRESHOLD;
  }

  private _parallelChunkConcurrency(): number {
    const batchConcurrency = this._TransferOption.batchConcurrency || 1;
    return Math.max(2, Math.floor(PARALLEL_CHUNK_BUDGET / Math.max(1, batchConcurrency)));
  }

  private _uploadTarget(): string {
    return this._targetFsPath + (this._TransferOption.useTempFile ? this._tempSuffix : '');
  }

  private _trackTempFile(uploadTarget: string) {
    if (this._TransferOption.useTempFile && !this._mustKeepTempFile) {
      this._leftoverTempFile = uploadTarget;
    }
  }

  private async _moveIntoPlace(uploadTarget: string) {
    const target = this._targetFsPath;
    const targetFs = this._targetFs;
    logger.info('moving from: ' + uploadTarget + ' to: ' + target);
    if (this._TransferOption.openSsh) {
      await targetFs.renameAtomic(uploadTarget, target);
      this._leftoverTempFile = undefined;
      return;
    }

    this._mustKeepTempFile = true;
    this._leftoverTempFile = undefined;
    try {
      await targetFs.unlink(target);
    } catch (error) {
      // Just ignore
    }
    await targetFs.rename(uploadTarget, target);
    this._mustKeepTempFile = false;
  }

  // On a dropped connection the delete fails too. basic-ftp also closes the
  // connection when an upload is aborted; see removeLeftoverTempFile().
  private async _discardTempFile(targetFs: FileSystem, uploadTarget: string, run: number) {
    if (!this._TransferOption.useTempFile) {
      return;
    }
    if (this._mustKeepTempFile) {
      logger.warn(`${this._targetFsPath} may be missing; its new version is at ${uploadTarget}`);
      return;
    }
    // a retry already reuses this path, so a late cleanup would delete its file
    if (run !== this._runCount) {
      return;
    }
    try {
      await targetFs.unlink(uploadTarget);
      this._leftoverTempFile = undefined;
    } catch (error) {
      logger.debug(`could not remove temp file ${uploadTarget}: ${error.message}`);
    }
  }

  // Deletes a remote temp file the failed attempt couldn't, over a connection
  // that works. Only for a task that won't be retried automatically.
  async removeLeftoverTempFile(connect: () => Promise<FileSystem>) {
    const leftover = this._leftoverTempFile;
    if (!leftover || this._transferDirection !== TransferDirection.LOCAL_TO_REMOTE) {
      return;
    }
    const run = this._runCount;
    try {
      const targetFs = await connect();
      // Retry Transfer may have started writing to it again meanwhile
      if (run === this._runCount && this._leftoverTempFile === leftover) {
        await targetFs.unlink(leftover);
        this._leftoverTempFile = undefined;
      }
    } catch (error) {
      logger.warn(`could not remove temp file ${leftover}: ${error.message}`);
    }
  }

  // Same shape as _transferFile(), but the byte-moving part is delegated to
  // the target/source filesystem's parallel-chunk transfer instead of a piped
  // stream. perserveTargetMode is resolved up front here (one extra
  // open/fstat/close) rather than reused from a handle kept open across the
  // whole transfer, since getToFile()/putFromFile() own their handles.
  private async _transferFileParallel() {
    const src = this._srcFsPath;
    const target = this._targetFsPath;
    const srcFs = this._srcFs;
    const targetFs = this._targetFs;
    const { perserveTargetMode, useTempFile, fallbackMode, atime, mtime, filePerm, size } =
      this._TransferOption;
    let mode = filePerm ? parseInt(String(filePerm), 8) : this._TransferOption.mode;
    const uploadTarget = this._uploadTarget();
    const run = this._runCount;
    const totalSize = size || 0;

    if (
      mode === undefined &&
      perserveTargetMode &&
      this._transferDirection === TransferDirection.LOCAL_TO_REMOTE
    ) {
      try {
        const fd = await targetFs.open(target, 'r');
        try {
          mode = (await targetFs.fstat(fd)).mode;
        } finally {
          await targetFs.close(fd);
        }
      } catch {
        mode = fallbackMode;
      }
    }

    const transferOption = {
      size: totalSize,
      mode,
      concurrency: this._parallelChunkConcurrency(),
      onProgress: (transferred: number) => this._reportProgress(transferred),
      token: this.token,
    };

    try {
      this._trackTempFile(uploadTarget);
      if (this._transferDirection === TransferDirection.REMOTE_TO_LOCAL) {
        await srcFs.getToFile(src, uploadTarget, transferOption);
      } else {
        await targetFs.putFromFile(src, uploadTarget, transferOption);
      }

      if (atime && mtime) {
        try {
          const fd = await targetFs.open(uploadTarget, 'r+');
          try {
            await targetFs.futimes(fd, Math.floor(atime / 1000), Math.floor(mtime / 1000));
          } finally {
            await targetFs.close(fd);
          }
        } catch (error) {
          if (!hasWarnedModifedTimePermission) {
            hasWarnedModifedTimePermission = true;
            logger.warn(`Can't set modified time to the file because ${error.message}`);
          }
        }
      }

      if (useTempFile) {
        await this._moveIntoPlace(uploadTarget);
      }
    } catch (error) {
      await this._discardTempFile(targetFs, uploadTarget, run);
      throw error;
    }
  }

  private async _transferFile() {
    const src = this._srcFsPath;
    const target = this._targetFsPath;
    const srcFs = this._srcFs;
    const targetFs = this._targetFs;
    const { perserveTargetMode, useTempFile, fallbackMode, atime, mtime, filePerm } =
      this._TransferOption;
    // Set the mode if it's specified in the config, otherwise get mode from server.
    let mode = filePerm ? parseInt(String(filePerm), 8) : this._TransferOption.mode;
    let targetFd; // Destination file
    let uploadFd; // Temp file or destination file when no temp file is used
    const uploadTarget = this._uploadTarget();
    const run = this._runCount;
    const openUploadTarget = async () => {
      uploadFd = await targetFs.open(uploadTarget, 'w');
      this._trackTempFile(uploadTarget);
    };
    const openSource = async () => {
      this._handle = await srcFs.get(src);
    };

    try {
      // Use mode first.
      // Then check perserveTargetMode and fallback to fallbackMode if fail to get mode of target
      if (mode === undefined && perserveTargetMode) {
        if (useTempFile) {
          await allSettledOrThrow([
            targetFs
              .open(target, 'r') // Get handle for reading the target mode
              .then(fd => (targetFd = fd))
              .catch(() => null), // Leave unset if target file doesn't exist
            openUploadTarget(), // Get handle for the file upload
          ]);
        } else {
          await openUploadTarget();
          targetFd = uploadFd;
        }

        if (targetFd) {
          await allSettledOrThrow([
            openSource(),
            targetFs
              .fstat(targetFd)
              .then(stat => stat.mode)
              .catch(() => fallbackMode)
              .then(targetMode => (mode = targetMode)),
          ]);
        } else {
          await openSource();
          mode = fallbackMode;
        }
      } else {
        await allSettledOrThrow([openSource(), openUploadTarget()]);
      }

      if (useTempFile) {
        logger.info('uploading temp file: ' + uploadTarget);
      }
      await targetFs.put(this._handle, uploadTarget, {
        mode,
        fd: uploadFd,
        autoClose: false,
        onProgress: transferred => this._reportProgress(transferred),
      });
      if (atime && mtime) {
        try {
          await targetFs.futimes(uploadFd, Math.floor(atime / 1000), Math.floor(mtime / 1000));
        } catch (error) {
          if (!hasWarnedModifedTimePermission) {
            hasWarnedModifedTimePermission = true;
            logger.warn(`Can't set modified time to the file because ${error.message}`);
          }
        }
      }

      if (useTempFile) {
        await this._moveIntoPlace(uploadTarget);
      }
    } catch (error) {
      if (uploadFd !== undefined) {
        await targetFs.close(uploadFd).catch(() => undefined);
        await this._discardTempFile(targetFs, uploadTarget, run);
      }
      throw error;
    } finally {
      if (useTempFile && targetFd) {
        targetFs.close(targetFd).catch(() => undefined);
      }
    }
    await targetFs.close(uploadFd);
  }
}
