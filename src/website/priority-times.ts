import type { DbSchedule } from "../db/schema.ts";
import { ScheduleCommand } from "../types/db.types.ts";

/** Priority at certain times. The bot stores it as two schedules: one that gives priority, and one that takes it away. */
export type PriorityTimes = {
	days: number[], // it starts on these days, 0 is Sunday
	start: string, // HH:MM
	end: string,
	later: number, // how many days after the start it ends
	timezone: string,
};
export type PriorityWindow = { times: PriorityTimes, add: DbSchedule, remove: DbSchedule };

const DAY = 24 * 60;
const WEEK = 7 * DAY;
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const toMinutes = (time: string) => Number(time.substring(0, 2)) * 60 + Number(time.substring(3));
const toTime = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const getLength = ({ start, end, later }: PriorityTimes) => later * DAY + toMinutes(end) - toMinutes(start);
const getStarts = ({ days, start }: PriorityTimes) => days.map(day => day * DAY + toMinutes(start));

export function toCrons({ days, start, end, later }: PriorityTimes) {
	const build = (time: string, onDays: number[]) => {
		const minutes = toMinutes(time);
		return `${minutes % 60} ${Math.floor(minutes / 60)} * * ${onDays.length === 7 ? "*" : [...onDays].sort().join(",")}`;
	};
	return { add: build(start, days), remove: build(end, days.map(day => (day + later) % 7)) };
}

/** Whether any of them runs into itself or another one. The first to end would take priority away from both. */
export function isOverlapping(all: PriorityTimes[]) {
	const windows = all.flatMap(times => getStarts(times).map(start => ({ start, length: getLength(times) }))).sort((a, b) => a.start - b.start);
	return windows.some(({ start, length }, index) => {
		const next = windows[index + 1]?.start ?? windows[0].start + WEEK;
		return start + length >= next;
	});
}

export function isPositive(times: PriorityTimes) {
	return getLength(times) > 0;
}

/** Whether it's within these times right now. */
export function isActive(times: PriorityTimes, now = new Date()) {
	const parts = new Intl.DateTimeFormat("en-US", { timeZone: times.timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
	const get = (type: string) => parts.find(part => part.type === type).value;
	const minute = DAY_NAMES.indexOf(get("weekday").toLowerCase()) * DAY + Number(get("hour")) * 60 + Number(get("minute"));
	return getStarts(times).some(start => (minute - start + WEEK) % WEEK < getLength(times));
}

/** Reads schedules that are a time and days of the week, such as "0 18 * * 5" or "30 9 * * MON-FRI". */
function readCron(cron: string) {
	const [minute, hour, date, month, weekdays] = cron.trim().toLowerCase().split(/\s+/);
	if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || date !== "*" || month !== "*") return;
	const days = new Set<number>();
	for (const part of weekdays.split(",")) {
		const [from, to = from] = (part === "*" ? "0-6" : part).split("-").map(day => (DAY_NAMES.includes(day) ? DAY_NAMES.indexOf(day) : /^[0-7]$/.test(day) ? Number(day) : NaN));
		if (!(from <= to)) return;
		for (let day = from; day <= to; day++) days.add(day % 7);
	}
	return { minutes: Number(hour) * 60 + Number(minute), days: [...days].sort() };
}

/** Finds which schedules for one role or person in one queue belong together. Schedules without a match aren't included. */
export function findWindows(schedules: DbSchedule[]): PriorityWindow[] {
	const removes = schedules.filter(row => row.command === ScheduleCommand.PrioritizeRemove);
	const windows: PriorityWindow[] = [];
	for (const add of schedules.filter(row => row.command === ScheduleCommand.PrioritizeAdd)) {
		const from = readCron(add.cron);
		if (!from) continue;
		const matches = removes.flatMap(remove => {
			const to = readCron(remove.cron);
			if (!to || remove.timezone !== add.timezone || to.days.length !== from.days.length) return [];
			return [0, 1, 2, 3, 4, 5, 6, 7]
				.filter(later => from.days.every(day => to.days.includes((day + later) % 7)))
				.map(later => ({
					add,
					remove,
					times: { days: from.days, start: toTime(from.minutes), end: toTime(to.minutes), later, timezone: add.timezone ?? process.env.DEFAULT_SCHEDULE_TIMEZONE },
				}))
				.filter(({ times }) => isPositive(times) && !isOverlapping([times]));
		}).sort((a, b) => getLength(a.times) - getLength(b.times));
		if (!matches.length) continue;
		windows.push(matches[0]);
		removes.splice(removes.indexOf(matches[0].remove), 1);
	}
	return windows;
}
