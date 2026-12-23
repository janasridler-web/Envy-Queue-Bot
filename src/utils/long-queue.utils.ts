import { min } from "lodash-es";

import { Queries } from "../db/queries.ts";
import type { DbQueue } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { ClientUtils } from "./client.utils.ts";
import { DisplayUtils } from "./display.utils.ts";

const MINUTE_MS = 60_000n;

/** The extra note on a display while too many people are waiting, or someone has been waiting too long. */
export namespace LongQueueUtils {
	export function isLong(store: Store, queue: DbQueue) {
		if (!queue.longQueueNote) return false;
		const members = store.dbMembers().filter(member => member.queueId === queue.id);
		if (queue.longQueueSize && members.size > queue.longQueueSize) return true;
		if (!queue.longQueueWaitMinutes || !members.size) return false;
		const earliest = min(members.map(member => member.joinTime));
		return BigInt(Date.now()) - earliest > queue.longQueueWaitMinutes * MINUTE_MS;
	}

	const shown = new Map<bigint, boolean>();

	/** Called on a timer, because a wait can pass the limit without anyone doing anything. */
	export async function updateDisplays() {
		for (const queue of Queries.selectAllQueues()) {
			if (!queue.longQueueWaitMinutes) {
				shown.delete(queue.id);
				continue;
			}
			const guild = await ClientUtils.getGuild(queue.guildId);
			if (!guild) continue;
			const store = new Store(guild);
			const long = isLong(store, queue);
			if (shown.get(queue.id) !== long) {
				shown.set(queue.id, long);
				DisplayUtils.requestDisplayUpdate({ store, queueId: queue.id });
			}
		}
	}

	/** Reads "2h 30m", "2h30", "90m", "2.5h", "2:30" or "off" as minutes. null if it can't. A bare number is unclear, so only 0 is accepted. */
	export function parseWait(text: string): bigint | null {
		const input = text.trim().toLowerCase();
		if (["0", "off", "none"].includes(input)) return 0n;
		const clock = /^(\d+):([0-5]\d)$/.exec(input);
		if (clock) return BigInt(clock[1]) * 60n + BigInt(clock[2]);
		const match = /^(?:(\d+(?:\.\d+)?)\s*h(?:(?:ou)?rs?)?)?\s*(?:(\d+)\s*(m(?:in(?:ute)?s?)?)?)?$/.exec(input);
		if (!match || (!match[1] && !match[3])) return null;
		return BigInt(Math.round(Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)));
	}

	export function formatWait(minutes: bigint) {
		const hours = minutes / 60n;
		const rest = minutes % 60n;
		return [hours && `${hours}h`, rest && `${rest}m`].filter(Boolean).join(" ");
	}
}
