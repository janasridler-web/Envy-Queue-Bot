import { CallNextUtils } from "./call-next.utils.ts";
import { HoldUtils } from "./hold.utils.ts";
import { LongQueueUtils } from "./long-queue.utils.ts";
import { PersonLogUtils } from "./person-log.utils.ts";
import { ReadyCheckUtils } from "./ready-check.utils.ts";

/** Runs everything about calls, holds and ready checks that depends on time. */
export namespace WaitlistUtils {
	const INTERVAL_MS = 15_000;
	let isRunning = false;

	export function start() {
		CallNextUtils.extendCallsAfterRestart();
		ReadyCheckUtils.extendChecksAfterRestart();
		setInterval(tick, INTERVAL_MS);
	}

	export async function tick() {
		if (isRunning) return;
		isRunning = true;
		try {
			for (const step of [
				CallNextUtils.expireCalls,
				CallNextUtils.deleteOldAccepted,
				HoldUtils.expireHolds,
				HoldUtils.expireRequests,
				ReadyCheckUtils.expireChecks,
				ReadyCheckUtils.sendDueChecks,
				LongQueueUtils.updateDisplays,
				PersonLogUtils.deleteOld,
			]) {
				try {
					await step();
				}
				catch (error) {
					console.error(`Waitlist step ${step.name} failed:`, error);
				}
			}
		}
		finally {
			isRunning = false;
		}
	}
}
