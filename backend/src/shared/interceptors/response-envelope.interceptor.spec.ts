import { firstValueFrom, of } from 'rxjs';
import type { CallHandler } from '@nestjs/common';
import { ResponseEnvelopeInterceptor } from './response-envelope.interceptor';

describe('ResponseEnvelopeInterceptor', () => {
  const interceptor = new ResponseEnvelopeInterceptor();

  function intercept(value: unknown): Promise<unknown> {
    const next: CallHandler = { handle: () => of(value) };
    return firstValueFrom(interceptor.intercept({} as never, next));
  }

  it('wraps a domain result that has success true but no data field', async () => {
    const result = {
      success: true,
      created: [{ id: 'sa-1' }],
      failures: [],
      payrollWarning: false,
      warnings: [],
    };

    await expect(intercept(result)).resolves.toEqual({
      success: true,
      data: result,
    });
  });

  it('passes through a response that is already an envelope', async () => {
    const envelope = { success: true, data: { id: '1' } };

    await expect(intercept(envelope)).resolves.toBe(envelope);
  });

  it('wraps a plain object', async () => {
    await expect(intercept({ id: '1' })).resolves.toEqual({
      success: true,
      data: { id: '1' },
    });
  });

  it('keeps paginated results in the envelope meta slot', async () => {
    const page = {
      data: [{ id: '1' }],
      meta: { total: 1, page: 1, limit: 20, pages: 1 },
    };

    await expect(intercept(page)).resolves.toEqual({
      success: true,
      data: page.data,
      meta: page.meta,
    });
  });
});
