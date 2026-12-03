/**
 * Recalculate attendance only for employees who have MORNING/AFTERNOON leave
 * overlapping the given month (half-day leave ≡ virtual punch rule).
 *
 * Usage (from backend/):
 *   npx ts-node -r tsconfig-paths/register --transpile-only scripts/recalculate-half-leave-attendance.ts --month=11 --year=2026
 */
import 'reflect-metadata';
import { join } from 'path';
import { register } from 'tsconfig-paths';
import { PrismaClient } from '@prisma/client';

register({
  baseUrl: join(__dirname, '..'),
  paths: { '@/*': ['src/*'] },
});

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

async function main(): Promise<void> {
  const month = Number(argValue('month') ?? process.env.MONTH);
  const year = Number(argValue('year') ?? process.env.YEAR);
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('Pass --month=1..12');
  }
  if (!Number.isInteger(year) || year < 2000) {
    throw new Error('Pass --year=YYYY');
  }

  const monthStart = new Date(Date.UTC(year, month - 1, 1));
  const monthEnd = new Date(Date.UTC(year, month, 0));

  const prisma = new PrismaClient();
  try {
    const halfLeaveRows = await prisma.leaveRequestPeriod.findMany({
      where: {
        dayPortion: { in: ['MORNING', 'AFTERNOON'] },
        startDate: { lte: monthEnd },
        endDate: { gte: monthStart },
        leaveRequest: {
          deletedAt: null,
          status: 'APPROVED',
        },
      },
      select: {
        dayPortion: true,
        startDate: true,
        endDate: true,
        leaveRequest: {
          select: {
            companyId: true,
            employeeId: true,
            leaveType: true,
            requestNumber: true,
          },
        },
      },
    });

    const byEmployee = new Map<
      string,
      { companyId: string; employeeId: string; portions: string[] }
    >();
    for (const row of halfLeaveRows) {
      const { companyId, employeeId } = row.leaveRequest;
      const key = `${companyId}:${employeeId}`;
      const existing = byEmployee.get(key);
      if (existing) {
        existing.portions.push(row.dayPortion);
      } else {
        byEmployee.set(key, {
          companyId,
          employeeId,
          portions: [row.dayPortion],
        });
      }
    }

    if (byEmployee.size === 0) {
      console.log(
        `No approved MORNING/AFTERNOON leave overlapping ${year}-${String(month).padStart(2, '0')}.`,
      );
      return;
    }

    console.log(
      `Found ${byEmployee.size} employee(s) with half-day leave in ${year}-${String(month).padStart(2, '0')}.`,
    );

    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../src/app.module');
    const { AttendanceService } = await import(
      '../src/modules/attendance/application/services/attendance.service'
    );

    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    try {
      const attendance = app.get(AttendanceService);
      let updated = 0;
      let skipped = 0;
      for (const target of byEmployee.values()) {
        const before = await prisma.attendanceRecord.findFirst({
          where: {
            companyId: target.companyId,
            employeeId: target.employeeId,
            month,
            year,
          },
          select: {
            id: true,
            absentDays: true,
            paidDays: true,
            flaggedDays: true,
          },
        });
        if (!before) {
          skipped += 1;
          console.log(
            `  skip ${target.employeeId}: no attendance record for month`,
          );
          continue;
        }
        console.log(
          `  recalc ${target.employeeId} (${[...new Set(target.portions)].join(',')}) absent=${before.absentDays}…`,
        );
        await attendance.recalculateCompanyAttendanceMonth(
          target.companyId,
          month,
          year,
          target.employeeId,
        );
        const after = await prisma.attendanceRecord.findFirst({
          where: { id: before.id },
          select: { absentDays: true, paidDays: true, flaggedDays: true },
        });
        const changed =
          after &&
          (Number(after.absentDays) !== Number(before.absentDays) ||
            Number(after.paidDays) !== Number(before.paidDays) ||
            after.flaggedDays !== before.flaggedDays);
        if (changed) {
          updated += 1;
          console.log(
            `    → absent ${before.absentDays}→${after?.absentDays} paid ${before.paidDays}→${after?.paidDays} flags ${before.flaggedDays}→${after?.flaggedDays}`,
          );
        } else {
          console.log('    → unchanged');
        }
      }
      console.log(
        `Done. ${updated} changed, ${skipped} skipped (no record), ${byEmployee.size} targeted.`,
      );
    } finally {
      await app.close();
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
