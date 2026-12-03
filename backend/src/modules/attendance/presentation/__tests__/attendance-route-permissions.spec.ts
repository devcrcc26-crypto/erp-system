import * as fs from 'fs';
import * as path from 'path';

const CONTROLLER_PATH = path.join(
  __dirname,
  '..',
  'attendance.controller.ts',
);

const PERMISSION_DECORATORS = [
  '@RequirePermission',
  '@RequireAnyPermission',
  '@DelegatePermissionCheck',
] as const;

function routesMissingPermissionDecorator(source: string): string[] {
  const lines = source.split('\n');
  const missing: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const routeMatch = line.match(/^\s*@(Get|Post|Patch|Put|Delete)\(/);
    if (!routeMatch) {
      continue;
    }

    const windowBefore = lines
      .slice(Math.max(0, index - 8), index + 1)
      .join('\n');
    const windowAfter = lines
      .slice(index, Math.min(lines.length, index + 12))
      .join('\n');
    const windowText = `${windowBefore}\n${windowAfter}`;
    const hasDecorator = PERMISSION_DECORATORS.some((decorator) =>
      windowText.includes(decorator),
    );
    if (!hasDecorator) {
      missing.push(`${routeMatch[1]} at line ${index + 1}`);
    }
  }

  return missing;
}

function reviewRecordingRoutesRequireEdit(source: string): string[] {
  const patterns = [
    "review/:month/:year/records/preview",
    "review/:month/:year/records'",
    "review/records/:type/:id'",
  ];
  const violations: string[] = [];
  const lines = source.split('\n');

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const hitsRoute = patterns.some((fragment) => line.includes(fragment));
    if (!hitsRoute) {
      continue;
    }
    const windowText = lines
      .slice(Math.max(0, index - 12), Math.min(lines.length, index + 4))
      .join('\n');
    const hasEdit =
      windowText.includes("module: 'attendance', action: 'edit'") ||
      windowText.includes('module: "attendance", action: "edit"');
    if (!hasEdit) {
      violations.push(`review route at line ${index + 1} lacks attendance.edit`);
    }
  }

  return violations;
}

describe('AttendanceController permission decorator coverage', () => {
  const source = fs.readFileSync(CONTROLLER_PATH, 'utf8');

  it('decorates every HTTP route with an explicit permission guard', () => {
    const missing = routesMissingPermissionDecorator(source);
    expect(missing).toEqual([]);
  });

  it('requires attendance.edit on attendance review recording routes', () => {
    expect(reviewRecordingRoutesRequireEdit(source)).toEqual([]);
  });
});