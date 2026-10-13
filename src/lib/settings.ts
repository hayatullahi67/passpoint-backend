import { prisma } from './prisma.js';

/**
 * Platform-wide rules the super admin can change. Each has a default and a
 * safe range; anything not yet saved in the database uses its default.
 */
export const SETTING_RULES = {
  /** The longest a single visitor code may stay valid, in days. */
  passMaxWindowDays: { default: 7, min: 1, max: 30 },
  /** How far ahead a visitor code may be booked, in days. */
  passMaxDaysAhead: { default: 31, min: 1, max: 90 },
} as const;

export type SettingKey = keyof typeof SETTING_RULES;
export type PlatformSettings = Record<SettingKey, number>;

const KEYS = Object.keys(SETTING_RULES) as SettingKey[];

export async function getSettings(): Promise<PlatformSettings> {
  const rows = await prisma.platformSetting.findMany();
  const saved = new Map(rows.map((row) => [row.key, Number(row.value)]));

  const settings = {} as PlatformSettings;
  for (const key of KEYS) {
    const rule = SETTING_RULES[key];
    const value = saved.get(key);
    // A stored value outside the allowed range is ignored rather than trusted.
    settings[key] =
      value !== undefined && Number.isInteger(value) && value >= rule.min && value <= rule.max ? value : rule.default;
  }
  return settings;
}

export async function updateSettings(changes: Partial<PlatformSettings>): Promise<PlatformSettings> {
  for (const key of KEYS) {
    const value = changes[key];
    if (value === undefined) continue;
    await prisma.platformSetting.upsert({
      where: { key },
      create: { key, value: String(value) },
      update: { value: String(value) },
    });
  }
  return getSettings();
}
