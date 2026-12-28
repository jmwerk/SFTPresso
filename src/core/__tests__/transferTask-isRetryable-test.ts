import { isRetryable } from '../transferTask';

function errorWith(props: object, message = 'transfer failed') {
  return Object.assign(new Error(message), props);
}

describe('isRetryable', () => {
  it('retries transient network errors', () => {
    for (const code of [
      'ECONNRESET',
      'ETIMEDOUT',
      'EPIPE',
      'ENOTCONN',
      'ECONNREFUSED',
      'ECONNABORTED',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ENETRESET',
      'EAI_AGAIN',
    ]) {
      expect(isRetryable(errorWith({ code }))).toBe(true);
    }
  });

  it.each([
    'Server sent FIN packet unexpectedly, closing connection.',
    'Server closed connection unexpectedly.',
    'Socket closed due to transmission error (control socket)',
    'Timeout (control socket)',
    'Timeout (data socket)',
    'Timeout when trying to open data connection to 203.0.113.10:50000',
  ])('retries a connection basic-ftp reports as dropped: %s', message => {
    expect(isRetryable(new Error(message))).toBe(true);
    // what every later command on that client fails with
    expect(isRetryable(errorWith({ code: '0' }, `Client is closed because ${message}`))).toBe(true);
  });

  it.each(['Not connected', 'No connection', 'Connection lost', 'Keepalive timeout'])(
    'retries a connection ssh2 reports as dropped: %s',
    message => {
      expect(isRetryable(new Error(message))).toBe(true);
    }
  );

  it('does not retry on a client we closed ourselves', () => {
    expect(
      isRetryable(errorWith({ code: '0' }, 'Client is closed because User closed client'))
    ).toBe(false);
  });

  it('does not retry permission or not-found errors', () => {
    expect(isRetryable(errorWith({ code: 'EACCES' }))).toBe(false);
    expect(isRetryable(errorWith({ code: 'ENOENT' }))).toBe(false);
    // SFTP_STATUS_CODE.PERMISSION_DENIED
    expect(isRetryable(errorWith({ code: 3 }))).toBe(false);
  });

  it('retries FTP 4xx replies but not 5xx', () => {
    expect(isRetryable(errorWith({ code: 421 }, 'Service not available'))).toBe(true);
    expect(isRetryable(errorWith({ code: 450 }, 'File busy'))).toBe(true);
    expect(isRetryable(errorWith({ code: 550 }, 'File unavailable'))).toBe(false);
    expect(isRetryable(errorWith({ code: 530 }, 'Not logged in'))).toBe(false);
  });

  it('retries a server that stopped responding', () => {
    expect(isRetryable(new Error('No response from server'))).toBe(true);
  });

  it('retries an ssh2 channel that went away', () => {
    expect(isRetryable(new Error('Channel closed'))).toBe(true);
    expect(isRetryable(new Error('(SSH) Channel open failure'))).toBe(true);
  });

  it('does not retry permission failures reported only in the message', () => {
    expect(isRetryable(new Error('Permission denied'))).toBe(false);
    expect(isRetryable(new Error('No such file or directory'))).toBe(false);
  });

  it('treats unknown and missing errors as fatal', () => {
    expect(isRetryable(new Error('something we have never seen'))).toBe(false);
    expect(isRetryable(errorWith({ code: 'ESOMETHING' }))).toBe(false);
    expect(isRetryable(null)).toBe(false);
    expect(isRetryable(undefined)).toBe(false);
  });
});
