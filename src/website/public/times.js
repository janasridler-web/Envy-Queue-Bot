import { busyTimes, button, h, queueFilter, waitTimes } from "/shared.js";

// The page for members. It only ever asks the bot for the two grids.

const POLL_MS = 60_000;
const app = document.getElementById("app");

let times; // what the bot last sent
let days = 30;
let queue = null; // null = all queues
let loggedOut = false;
let offline = false;
let lastJson = "";

async function refresh() {
	const path = `/api/times?days=${days}&queue=${queue ?? ""}`;
	try {
		const response = await fetch(path);
		const result = await response.json();
		if (path !== `/api/times?days=${days}&queue=${queue ?? ""}`) return; // they've chosen something else since
		loggedOut = response.status === 401;
		if (!response.ok && !loggedOut) throw new Error(result.error);
		const json = JSON.stringify([path, loggedOut, result]);
		if (json === lastJson && !offline) return;
		lastJson = json;
		offline = false;
		if (!loggedOut) {
			times = result;
			queue = result.queue; // the queue may have been deleted
		}
	}
	catch {
		offline = true;
	}
	render();
}

function choose(changes) {
	({ days = days, queue = queue } = changes);
	render();
	refresh();
}

function render() {
	// The page is redrawn when something changes, so remember where the keyboard was and how far everything was scrolled
	const key = document.activeElement?.dataset?.key;
	const { scrollX, scrollY } = window;
	const getScrollable = () => [...app.querySelectorAll(".scroll-x")];
	const scrolled = getScrollable().map(element => element.scrollLeft);
	app.replaceChildren(...(loggedOut ? [loginPage()] : timesPage()));
	if (key) app.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
	getScrollable().forEach((element, index) => { element.scrollLeft = scrolled[index] ?? 0; });
	window.scrollTo(scrollX, scrollY);
}

function loginPage() {
	const problem = new URLSearchParams(location.search).get("problem");
	return h("div", { class: "login" },
		h("span", { class: "brand" }, "Queue times"),
		h("p", { class: "muted" }, "See when the queues are busy and how long the wait is."),
		problem === "access" && h("p", { class: "problem", role: "alert" }, "You don't have access. Ask an admin which role you need."),
		problem === "login" && h("p", { class: "problem", role: "alert" }, "The login didn't work. Try again in a moment."),
		h("a", { href: "/login?page=times" }, "Log in with Discord")
	);
}

async function logOut() {
	await fetch("/api/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
	history.replaceState(null, "", "/times");
	await refresh();
}

function timesPage() {
	const problem = offline && h("p", { class: "offline", role: "alert" }, "I can't reach the bot. This may be out of date.");
	if (!times) return [problem || h("p", { class: "loading" }, "Loading...")];
	return [
		h("header", {},
			h("span", { class: "brand" }, "Queue times"),
			h("div", { class: "account" },
				h("span", {}, times.server),
				times.isAdmin && h("a", { class: "plain", href: "/" }, "Admin site"),
				button("Log out", logOut, { "data-key": "logout" }))
		),
		problem,
		h("main", {},
			h("div", { class: "top" },
				h("div", {}, h("h1", {}, "When to queue"), h("p", { class: "muted" }, "How busy the queues are and how long the wait is, for each hour of the week.")),
				h("div", { class: "tabs", role: "group", "aria-label": "Period" }, [7, 30, 90].map(number =>
					button(`${number} days`, () => choose({ days: number }), { "aria-pressed": String(days === number), "data-key": `days-${number}` })))
			),
			queueFilter(times.queues, queue, id => choose({ queue: id })),
			times.since ? [busyTimes(times), waitTimes(times)] : h("p", {}, "Nothing has been counted yet. This fills in as people join queues and go to parties.")
		),
	].filter(Boolean);
}

refresh();
setInterval(() => { if (!document.hidden && !loggedOut) refresh(); }, POLL_MS);
