const HOUR = 60n;
const DAY = 24n * HOUR;

/** Times typed by admins, in whole minutes. */
export namespace DurationUtils {
	/** Reads "2h 30m", "2h30", "90m", "2.5h", "3d", "2:30" or "off". null if it can't. A bare number is unclear, so only 0 is accepted. */
	export function parse(text: string): bigint | null {
		const input = text.trim().toLowerCase();
		if (["0", "off", "none"].includes(input)) return 0n;
		const clock = /^(\d+):([0-5]\d)$/.exec(input);
		if (clock) return BigInt(clock[1]) * HOUR + BigInt(clock[2]);
		const match = /^(?:(\d+(?:\.\d+)?)\s*d(?:ays?)?)?\s*(?:(\d+(?:\.\d+)?)\s*h(?:(?:ou)?rs?)?)?\s*(?:(\d+)\s*(m(?:in(?:ute)?s?)?)?)?$/.exec(input);
		if (!match) return null;
		const [, days, hours, minutes, minuteUnit] = match;
		// "2h30" is fine, but "30" and "2d 30" could mean anything
		if (minutes ? !(minuteUnit || hours) : !(days || hours)) return null;
		return BigInt(Math.round(Number(days ?? 0) * 1440 + Number(hours ?? 0) * 60 + Number(minutes ?? 0)));
	}

	export function format(minutes: bigint) {
		if (minutes > DAY && minutes % DAY === 0n) return `${minutes / DAY} days`;
		const hours = minutes / HOUR;
		const rest = minutes % HOUR;
		return [hours && `${hours}h`, rest && `${rest}m`].filter(Boolean).join(" ");
	}
}
