import { UsersService } from 'src/modules/users/users.service';
import { SupportService } from 'src/modules/support/support.service';

/**
 * Production runs the API in Oregon and the database in Frankfurt, so every
 * database round trip crosses the Atlantic. A Prisma batch transaction sends
 * BEGIN, each query and COMMIT one after another: a page plus its count was
 * four trips, and the support counters seven. Measured on 2026-12-09 through
 * the dashboard: a database ping 0.85 s, the student list 1.6 s, the support
 * counters 1.6-2.0 s.
 *
 * None of these reads needs a shared snapshot (a total that is one off during
 * a concurrent write is harmless on a list page), so they run as parallel
 * reads. Same change as the playback liveness counts in 0df6c20.
 */

const forbidTransaction = jest.fn(() => {
  throw new Error('read-only list opened a transaction');
});

function usersService() {
  const prisma = {
    $transaction: forbidTransaction,
    user: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
  };
  const service = new UsersService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, prisma };
}

function supportService() {
  const prisma = {
    $transaction: forbidTransaction,
    supportTicket: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 2),
    },
  };
  const service = new SupportService(prisma as never, {} as never, {} as never);
  return { service, prisma };
}

beforeEach(() => forbidTransaction.mockClear());

describe('read-only list pages run their reads in parallel, not in a transaction', () => {
  it('the student list', async () => {
    const { service, prisma } = usersService();
    await expect(service.list({ page: 1, pageSize: 20 })).resolves.toMatchObject({ meta: { total: 0 } });
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.count).toHaveBeenCalledTimes(1);
    expect(forbidTransaction).not.toHaveBeenCalled();
  });

  it('the teacher directories', async () => {
    const { service, prisma } = usersService();
    await service.listTeachers({ page: 1, pageSize: 20 });
    await service.listTeachersForAdmin({ page: 1, pageSize: 20 } as never);
    expect(prisma.user.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.user.count).toHaveBeenCalledTimes(2);
    expect(forbidTransaction).not.toHaveBeenCalled();
  });

  it('the support inbox, a student\'s tickets and the counters', async () => {
    const { service, prisma } = supportService();
    await service.listForStaff({ page: 1, pageSize: 20 });
    await service.listForStudent({ userId: 'usr_1', page: 1, pageSize: 20 });
    await expect(service.counters()).resolves.toEqual({
      open: 2,
      pending: 2,
      resolved: 2,
      closed: 2,
      unread: 2,
      total: 8,
    });
    expect(prisma.supportTicket.count).toHaveBeenCalledTimes(7);
    expect(forbidTransaction).not.toHaveBeenCalled();
  });
});
