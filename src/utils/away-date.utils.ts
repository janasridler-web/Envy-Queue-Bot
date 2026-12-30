const DAY_MS = 24 * 60 * 60_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Calendar days as YYYY-MM-DD text. There are no times or timezones in them, and they sort correctly as text. */
export namespace AwayDateUtils {
	/** Today where the server is. */
	export function today(): string {
		try {
			return new Intl.DateTimeFormat("en-CA", {
				timeZone: process.env.DEFAULT_SCHEDULE_TIMEZONE || "UTC", year: "numeric", month: "2-digit", day: "2-digit",
			}).format(new Date(Date.now()));
		}
		catch {
			return new Date(Date.now()).toISOString().substring(0, 10);
		}
	}

	export function addDays(date: string, days: number): string {
		return new Date(Date.parse(date) + days * DAY_MS).toISOString().substring(0, 10);
	}

	export function daysBetween(from: string, to: string): number {
		return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
	}

	/** Like "Mon, Dec 28, 2026". The month is a word, so nobody mixes up the day and month. */
	export function format(date: string): string {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric",
		}).format(new Date(date));
	}

	/**
	 * Reads "28 Dec", "Dec 28 2026", "2026-12-28", "12/28", "today" or "tomorrow".
	 * Without a year it's the first such day from `notBefore` on.
	 * @throws an Error that's safe to show if it can't be read, or if it could mean two different days like 5/6.
	 */
	export function parse(text: string, notBefore: string): string {
		const input = text.trim().toLowerCase().replace(/[,.]/g, " ").replace(/(\d)(?:st|nd|rd|th)\b/g, "$1").replace(/\s+/g, " ").trim();
		if (input === "today") return today();
		if (input === "tomorrow") return addDays(today(), 1);

		let year: number, month: number, day: number;
		let match: RegExpExecArray;
		if ((match = /^(\d{4})[-/ ](\d{1,2})[-/ ](\d{1,2})$/.exec(input))) {
			[year, month, day] = match.slice(1).map(Number);
		}
		else if ((match = /^(\d{1,2})[- ]?([a-z]{3,9})(?:[- ](\d{4}))?$/.exec(input))) {
			[day, month, year] = [Number(match[1]), monthNumber(match[2]), match[3] && Number(match[3])] as number[];
		}
		else if ((match = /^([a-z]{3,9})[- ]?(\d{1,2})(?:[- ](\d{4}))?$/.exec(input))) {
			[month, day, year] = [monthNumber(match[1]), Number(match[2]), match[3] && Number(match[3])] as number[];
		}
		else if ((match = /^(\d{1,2})[-/](\d{1,2})(?:[-/](\d{4}))?$/.exec(input))) {
			const [first, second] = [Number(match[1]), Number(match[2])];
			if (first <= 12 && second <= 12 && first !== second) {
				throw new Error(`"${text.trim()}" could mean two different days. Write the month as a word, like "${first} ${title(MONTHS[second - 1])}" or "${second} ${title(MONTHS[first - 1])}".`);
			}
			[month, day] = second > 12 ? [first, second] : [second, first];
			year = match[3] && Number(match[3]) as any;
		}

		let date = month && toDate(year || Number(notBefore.substring(0, 4)), month, day);
		if (date && !year && date < notBefore) date = toDate(Number(notBefore.substring(0, 4)) + 1, month, day);
		if (!date) throw new Error(`I couldn't read "${text.trim()}" as a date. Try something like "28 Dec" or "2026-12-28".`);
		return date;
	}

	function monthNumber(name: string) {
		const full = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
		return full.findIndex(month => month.startsWith(name) || (name === "sept" && month === "september")) + 1;
	}

	/** undefined for days that don't exist, like Feb 30 */
	function toDate(year: number, month: number, day: number): string | undefined {
		const date = new Date(Date.UTC(year, month - 1, day));
		if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
		return date.toISOString().substring(0, 10);
	}

	function title(text: string) {
		return text[0].toUpperCase() + text.substring(1);
	}
}
