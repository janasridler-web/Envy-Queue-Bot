import { startMemberPage } from "/member-page.js";
import { busyTimes, button, h, queueFilter, waitTimes } from "/shared.js";

let days = 30;
let queue = null; // null = all queues

const page = startMemberPage({
	path: "/times",
	intro: "See when the queues are busy and how long the wait is.",
	getQuery: () => `?days=${days}&queue=${queue ?? ""}`,
	onresult: result => { queue = result.queue; }, // the queue may have been deleted
	draw: times => [
		h("div", { class: "top" },
			h("div", {}, h("h1", {}, "When to queue"), h("p", { class: "muted" }, "How busy the queues are and how long the wait is, for each hour of the week.")),
			h("div", { class: "tabs", role: "group", "aria-label": "Period" }, [7, 30, 90].map(number =>
				button(`${number} days`, () => choose({ days: number }), { "aria-pressed": String(days === number), "data-key": `days-${number}` })))
		),
		queueFilter(times.queues, queue, id => choose({ queue: id })),
		times.since ? [busyTimes(times), waitTimes(times)] : h("p", {}, "Nothing has been counted yet. This fills in as people join queues and go to parties."),
	],
});

function choose(changes) {
	({ days = days, queue = queue } = changes);
	page.redraw();
	page.refresh();
}
