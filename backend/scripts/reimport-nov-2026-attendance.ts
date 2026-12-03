/**
 * Overwrite-import November 2026 attendance into production from the Deli Excel.
 *
 *   $env:SEED_MODE='true'
 *   $env:DATABASE_URL = (prod direct :5432)
 *   $env:REDIS_ENABLED='false'
 *   npx ts-node -r tsconfig-paths/register --transpile-only `
 *     scripts/reimport-nov-2026-attendance.ts --allow-remote --apply
 *
 * Dry-run (default): preview only, no writes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { NestFactory } from '@nestjs/core';
import { PrismaClient } from '@prisma/client';
import {
  assertSeedMode,
  parseLoginSetupArgs,
  resolveDatabaseTarget,
} from './lib/login-setup-guards';

loadDotenv();

const MONTH = 11;
const YEAR = 2026;
const DEFAULT_XLSX = path.join(
  process.env.USERPROFILE ?? '',
  'Downloads',
  '月度汇总表_20261101_20261130.xlsx',
);

/**
 * Point DATABASE_URL at production direct (5432) when --allow-remote is set.
 */
function pinProductionDatabaseUrl(): void {
  const raw =
    process.env.PROD_DIRECT_URL || process.env.PROD_DATABASE_URL || '';
  if (!raw) {
    throw new Error('PROD_DIRECT_URL / PROD_DATABASE_URL is not set in .env');
  }
  const url = raw.includes(':6543') ? raw.replace(':6543', ':5432') : raw;
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
}

function resolveExcelPath(): string {
  const fromArg = process.argv
    .slice(2)
    .find((a) => a.startsWith('--file='))
    ?.slice('--file='.length);
  const candidate = fromArg || process.env.ATTENDANCE_XLSX || DEFAULT_XLSX;
  if (!fs.existsSync(candidate)) {
    throw new Error(`Excel not found: ${candidate}`);
  }
  return candidate;
}

async function main(): Promise<void> {
  assertSeedMode();
  const args = parseLoginSetupArgs(process.argv.slice(2));
  if (args.allowRemote) {
    pinProductionDatabaseUrl();
  }
  const target = resolveDatabaseTarget(args.allowRemote);
  process.env.REDIS_ENABLED = 'false';

  // Lazy-import Nest app after DATABASE_URL is pinned so Prisma/Config see prod.
  const { AppModule } = await import('../src/app.module');
  const { AttendanceService } = await import(
    '../src/modules/attendance/application/services/attendance.service'
  );

  const excelPath = resolveExcelPath();
  const prisma = new PrismaClient();

  console.log(
    `[reimport-nov-2026] ${args.apply ? 'APPLY' : 'dry-run'} host=${target.host} db=${target.database}`,
  );
  console.log(`[reimport-nov-2026] file=${excelPath}`);

  const before = await prisma.$queryRaw<
    Array<{ records: number; paid0: number }>
  >`
    SELECT COUNT(*)::int AS records,
      COUNT(*) FILTER (WHERE paid_days = 0)::int AS paid0
    FROM attendance_record
    WHERE year = ${YEAR} AND month = ${MONTH}
  `;
  const approval = await prisma.$queryRaw<
    Array<{ id: string; status: string }>
  >`
    SELECT id, status::text AS status
    FROM attendance_monthly_approval
    WHERE year = ${YEAR} AND month = ${MONTH}
  `;
  console.log(
    `[reimport-nov-2026] BEFORE records=${before[0]?.records ?? 0} paid0=${before[0]?.paid0 ?? 0} approval=${approval[0]?.status ?? 'none'}`,
  );

  if (approval.some((a) => a.status === 'APPROVED' || a.status === 'LOCKED')) {
    throw new Error(
      `Refused: November ${YEAR} approval is ${approval.map((a) => a.status).join(',')}`,
    );
  }

  const admin = await prisma.user.findFirst({
    where: {
      deletedAt: null,
      userRoles: {
        some: {
          deletedAt: null,
          role: { name: { contains: 'System Administrator', mode: 'insensitive' } },
        },
      },
    },
    select: { id: true, companyId: true, email: true },
  });
  if (!admin) {
    throw new Error('No System Administrator user found');
  }
  console.log(
    `[reimport-nov-2026] actor=${admin.email} company=${admin.companyId}`,
  );

  const buffer = fs.readFileSync(excelPath);
  const file = {
    buffer,
    originalname: path.basename(excelPath),
    mimetype:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    size: buffer.length,
    fieldname: 'file',
    encoding: '7bit',
    destination: '',
    filename: path.basename(excelPath),
    path: excelPath,
    stream: null as unknown as NodeJS.ReadableStream,
  } as Express.Multer.File;

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const attendance = app.get(AttendanceService);

  try {
    const preview = await attendance.previewImport(
      file,
      admin.companyId,
      admin.id,
    );

    const confidenceRank: Record<string, number> = {
      IDENTITY: 5,
      ID_MATCH: 4,
      NAME_HIGH: 3,
      NAME_REVIEW: 2,
      MANUAL: 1,
      MAPPED_INACTIVE: 0,
      NO_MATCH: 0,
      IGNORED: 0,
    };

    /** Prefer stronger match; on tie keep more payable hours / earlier index. */
    const rankMatchedRow = (
      row: (typeof preview.matched)[number],
      index: number,
    ): number => {
      const conf = confidenceRank[row.confidence] ?? 0;
      const score = typeof row.score === 'number' ? row.score : 0;
      const hours =
        typeof row.data?.payableHours === 'number' ? row.data.payableHours : 0;
      return conf * 1_000_000 + score * 1_000 + hours * 10 - index * 0.001;
    };

    const byEmployee = new Map<string, number[]>();
    preview.matched.forEach((row, index) => {
      if (!row.matchedEmployeeId) return;
      const list = byEmployee.get(row.matchedEmployeeId) ?? [];
      list.push(index);
      byEmployee.set(row.matchedEmployeeId, list);
    });

    const excludedMatchedIndices: number[] = [];
    for (const [employeeId, indices] of byEmployee) {
      if (indices.length < 2) continue;
      const ranked = [...indices].sort(
        (a, b) =>
          rankMatchedRow(preview.matched[b], b) -
          rankMatchedRow(preview.matched[a], a),
      );
      const keep = ranked[0];
      const drop = ranked.slice(1);
      excludedMatchedIndices.push(...drop);
      console.log(
        `[reimport-nov-2026] duplicate employee=${employeeId} keepIdx=${keep} ` +
          `dropIdx=[${drop.join(',')}] names=${drop
            .concat(keep)
            .map((i) => preview.matched[i].attendanceName)
            .join(' | ')}`,
      );
    }

    const reviewWithMatch = preview.review
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => Boolean(row.matchedEmployeeId));

    // Architectural / municipal staff not in the Deli file → Needs enrolment.
    const missingEmployeeActions = (preview.missingFromAttendance ?? []).map(
      (employee) => ({
        employeeId: employee.id,
        resolution: 'NEEDS_ENROLMENT' as const,
      }),
    );

    console.log(
      `[reimport-nov-2026] preview month=${preview.month}/${preview.year} ` +
        `matched=${preview.matched.length} review=${preview.review.length} ` +
        `rejected=${preview.rejected.length} ignored=${preview.ignored?.length ?? 0} ` +
        `missing=${preview.missingFromAttendance?.length ?? 0} ` +
        `alreadyImported=${preview.alreadyImported} ` +
        `confirmableReview=${reviewWithMatch.length} ` +
        `excludedDuplicates=${excludedMatchedIndices.length} ` +
        `needsEnrolment=${missingEmployeeActions.length}`,
    );
    if (missingEmployeeActions.length > 0) {
      console.log(
        `[reimport-nov-2026] needsEnrolmentNames=${(preview.missingFromAttendance ?? [])
          .map((m) => m.name)
          .join(' | ')}`,
      );
    }

    if (preview.month !== MONTH || preview.year !== YEAR) {
      throw new Error(
        `Excel period is ${preview.month}/${preview.year}, expected ${MONTH}/${YEAR}`,
      );
    }

    if (!args.apply) {
      console.log(
        '[reimport-nov-2026] dry-run complete — re-run with --apply --allow-remote to overwrite',
      );
      return;
    }

    const summary = await attendance.confirmImport(
      {
        previewToken: preview.previewToken,
        overwrite: true,
        confirmedReviewIndices: reviewWithMatch.map(({ index }) => index),
        excludedMatchedIndices,
        missingEmployeeActions,
      },
      admin.companyId,
      admin.id,
    );

    console.log(
      `[reimport-nov-2026] IMPORT imported=${summary.importedCount} ` +
        `autoMatched=${summary.autoMatchedCount} manual=${summary.manualAssignedCount} ` +
        `skippedReview=${summary.skippedReviewCount} rejected=${summary.rejectedCount}`,
    );
    if (summary.rejectedNames.length > 0) {
      console.log(
        `[reimport-nov-2026] rejectedNames=${summary.rejectedNames.join(' | ')}`,
      );
    }

    const after = await prisma.$queryRaw<
      Array<{ records: number; paid0: number; paid_gt0: number }>
    >`
      SELECT COUNT(*)::int AS records,
        COUNT(*) FILTER (WHERE paid_days = 0)::int AS paid0,
        COUNT(*) FILTER (WHERE paid_days > 0)::int AS paid_gt0
      FROM attendance_record
      WHERE year = ${YEAR} AND month = ${MONTH}
        AND company_id = ${admin.companyId}
    `;
    console.log(
      `[reimport-nov-2026] AFTER records=${after[0]?.records ?? 0} ` +
        `paid0=${after[0]?.paid0 ?? 0} paid>0=${after[0]?.paid_gt0 ?? 0}`,
    );

    const sample = await prisma.$queryRaw<
      Array<{
        employee_id: string;
        name: string;
        paid_days: number;
        present_days: number;
        payable_hours: number;
      }>
    >`
      SELECT ar.employee_id,
        TRIM(CONCAT(u.first_name, ' ', COALESCE(u.middle_name || ' ', ''), u.last_name)) AS name,
        ar.paid_days::float AS paid_days,
        ar.present_days::float AS present_days,
        ar.payable_hours::float AS payable_hours
      FROM attendance_record ar
      JOIN "user" u ON u.id = ar.employee_id
      WHERE ar.year = ${YEAR} AND ar.month = ${MONTH}
        AND ar.company_id = ${admin.companyId}
        AND (
          LOWER(u.first_name) LIKE '%tewele%'
          OR LOWER(u.first_name) LIKE '%abenezer%'
          OR LOWER(u.last_name) LIKE '%tewele%'
          OR LOWER(u.last_name) LIKE '%abenezer%'
        )
      ORDER BY name
    `;
    console.log(
      `[reimport-nov-2026] SAMPLE ${JSON.stringify(sample, null, 2)}`,
    );
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
