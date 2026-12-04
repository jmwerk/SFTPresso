import { getManualUploadOutcome } from '../manualUploadOutcome';

const success = {
  completed: true,
  uploaded: 1,
  failed: 0,
  cancelled: 0,
  scheduled: 1,
  stopped: false,
  skipped: 0,
};

describe('manual upload notification outcome', () => {
  it('confirms only a completed transfer', () => {
    expect(getManualUploadOutcome(success)).toBe('uploaded');
  });

  it('does not report success when the scheduler resolves after a failure', () => {
    expect(getManualUploadOutcome({ ...success, uploaded: 0, failed: 1 })).toBe('failed');
  });

  it('does not report success when the transfer throws', () => {
    expect(getManualUploadOutcome({ ...success, completed: false })).toBe('failed');
  });

  it('reports cancellation instead of success', () => {
    expect(getManualUploadOutcome({ ...success, uploaded: 0, cancelled: 1 })).toBe('cancelled');
    expect(getManualUploadOutcome({ ...success, stopped: true })).toBe('cancelled');
  });

  it('does not confirm skipped, empty or partially completed transfers', () => {
    expect(getManualUploadOutcome({ ...success, skipped: 1 })).toBe('skipped');
    expect(getManualUploadOutcome({ ...success, uploaded: 0, scheduled: 0 })).toBe('skipped');
    expect(getManualUploadOutcome({ ...success, scheduled: 2 })).toBe('skipped');
  });
});
