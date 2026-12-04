interface UploadResult {
  completed: boolean;
  uploaded: number;
  failed: number;
  cancelled: number;
  scheduled: number;
  stopped: boolean;
  skipped: number;
}

// scheduler.run() resolves even when individual tasks fail. Only a terminal
// success event for every scheduled task can justify a success notification.
export function getManualUploadOutcome(result: UploadResult) {
  if (!result.completed || result.failed > 0) {
    return 'failed';
  }
  if (result.cancelled > 0 || result.stopped) {
    return 'cancelled';
  }
  if (result.skipped > 0 || result.uploaded === 0 || result.uploaded !== result.scheduled) {
    return 'skipped';
  }
  return 'uploaded';
}
