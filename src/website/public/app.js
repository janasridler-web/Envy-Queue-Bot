const POLL_MS = 3000;
const SETTINGS_ICON = '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"></path><circle cx="16" cy="7" r="3"></circle><circle cx="8" cy="17" r="3"></circle></svg>';

const app = document.getElementById("app");
const dialog = document.getElementById("dialog");
const toastArea = document.getElementById("toast");

let state; // what the bot last sent
let away; // the same for the calendar, which is only loaded while it's open
let lastJson = "";
let loggedOut = false;
let offline = false;
let view = "queues";
let search = "";
let openPerson = null;
let month = null; // YYYY-MM
let day = null; // YYYY-MM-DD
let busy = false;

// Everything goes through here, and text is only ever added as text, so names can't add anything to the page
function h(tag, props = {}, ...children) {
	const element = document.createElement(tag);
	for (const [key, value] of Object.entries(props ?? {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
		else if (key === "value" || key === "checked") element[key] = value;
		else element.setAttribute(key, value === true ? "" : value);
	}
	element.append(...children.flat(3).filter(child => child !== undefined && child !== null && child !== false && child !== ""));
	return element;
}

const button = (label, onclick, props) => h("button", { type: "button", onclick, ...props }, label);

function duration(minutes) {
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	return `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`;
}

const ago = minutes => (minutes < 1 ? "Just now" : `${duration(minutes)} ago`);
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

// ====================================================================
//                         Talking to the bot
// ====================================================================

async function request(path, body) {
	const response = await fetch(path, body && {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const result = await response.json();
	if (response.status === 401) {
		loggedOut = true;
		dialog.close();
		render();
	}
	if (!response.ok) throw Object.assign(new Error(result.error), { group: result.group, known: true });
	return result;
}

async function refresh() {
	if (loggedOut) return;
	try {
		const next = await request("/api/state");
		const nextAway = view === "away" ? await request("/api/away") : away;
		const json = JSON.stringify([next, nextAway]);
		if (json === lastJson && !offline) return;
		lastJson = json;
		state = next;
		away = nextAway;
		offline = false;
	}
	catch (error) {
		if (loggedOut) return;
		if (offline) return;
		offline = true;
		console.error(error);
	}
	render();
}

async function poll() {
	if (!document.hidden) await refresh();
	setTimeout(poll, POLL_MS);
}

/** Returns true if it worked. Problems are shown in the open dialog, or at the bottom of the page. */
async function act(body, onProblem) {
	if (busy) return false;
	busy = true;
	try {
		const { message, undo } = await request("/api/action", body);
		dialog.close();
		showToast(message, undo);
		return true;
	}
	catch (error) {
		if (loggedOut) return false;
		const message = error.known ? error.message : "I couldn't reach the bot. Check that it's running, then try again.";
		if (onProblem) onProblem(message, error.group);
		else showToast(message);
		return false;
	}
	finally {
		busy = false;
		refresh();
	}
}

let toastTimer;
function showToast(message, undo) {
	clearTimeout(toastTimer);
	const hide = () => toastArea.replaceChildren();
	toastArea.replaceChildren(h("div", {},
		h("span", {}, message),
		undo ? button("Undo", () => { hide(); act(undo); }) : button("Close", hide)
	));
	toastTimer = setTimeout(hide, 10_000);
}

// ====================================================================
//                               Pages
// ====================================================================

function render() {
	// The page is redrawn when something changes, so remember where the keyboard was
	const focused = document.activeElement?.dataset?.key;
	const caret = document.activeElement?.selectionStart;
	const listScroll = app.querySelector(".away-list")?.scrollTop;
	app.className = view === "away" && !loggedOut ? "fit" : "";
	if (loggedOut) app.replaceChildren(loginPage());
	else if (state) app.replaceChildren(...page());
	else if (offline) app.replaceChildren(h("p", { class: "loading" }, "I can't reach the bot. Check that it's running."));
	const list = app.querySelector(".away-list");
	if (list && listScroll) list.scrollTop = listScroll;
	if (focused) {
		const element = app.querySelector(`[data-key="${CSS.escape(focused)}"]`);
		element?.focus();
		if (caret !== undefined && caret !== null && element?.type === "search") element.setSelectionRange(caret, caret);
	}
	fitLanes();
}

function loginPage() {
	const problem = new URLSearchParams(location.search).get("problem");
	return h("div", { class: "login" },
		h("span", { class: "brand" }, "Envy Queue Bot"),
		h("p", { class: "muted" }, "For queue admins only."),
		problem === "access" && h("p", { class: "problem", role: "alert" }, "You don't have access. Only people on the bot's admin list can use this site."),
		problem === "login" && h("p", { class: "problem", role: "alert" }, "The login didn't work. Try again. If it keeps happening, check the bot's log."),
		h("a", { href: "/login" }, "Log in with Discord")
	);
}

function page() {
	const tab = (name, label) => button(label, () => { view = name; search = ""; render(); if (name === "away") refresh(); }, { "aria-pressed": String(view === name), "data-key": `tab-${name}` });
	return [
		h("header", {},
			h("span", { class: "brand" }, "Envy Queue Bot"),
			h("nav", { "aria-label": "Pages" }, tab("queues", "Queues"), tab("away", "Time away"), tab("log", "Change log"),
				button("Bot settings", () => openSettings(null), { "data-key": "bot-settings" })),
			h("div", { class: "account" },
				state.guilds.length > 1
					? h("select", { "aria-label": "Server", "data-key": "server", onchange: event => changeServer(event.target.value) },
						state.guilds.map(({ id, name }) => h("option", { value: id, selected: id === state.guild.id }, name)))
					: state.guild.name,
				h("span", {}, "Signed in as ", h("b", {}, state.me)),
				button("Log out", logOut, { "data-key": "log-out" })
			)
		),
		offline && h("div", { class: "offline", role: "alert" }, "I can't reach the bot, so this may be out of date. Trying again..."),
		view === "log" ? logPage() : view === "away" ? awayPage() : queuesPage(),
	].filter(Boolean);
}

async function logOut() {
	await request("/api/logout", {}).catch(() => null);
	loggedOut = true;
	history.replaceState(null, "", "/");
	render();
}

async function changeServer(id) {
	await request("/api/server", { id }).catch(error => showToast(error.message));
	away = undefined;
	await refresh();
}

function logPage() {
	return h("main", {},
		h("h1", {}, "Change log"),
		h("p", { class: "muted" }, "What admins have changed here and who the bot has removed, newest first."),
		state.log.length
			? h("ol", { class: "log" }, state.log.map(entry => h("li", {},
				h("time", { datetime: new Date(entry.time).toISOString(), title: new Date(entry.time).toLocaleString() }, ago(Math.floor((Date.now() - entry.time) / 60_000))),
				h("span", {}, entry.who !== "Queue Bot" && h("b", {}, `${entry.who} `), entry.what)
			)))
			: h("p", { class: "empty" }, "Nothing yet.")
	);
}

function queuesPage() {
	const calls = state.queues.filter(queue => queue.call).length;
	const holding = new Set(state.queues.flatMap(queue => queue.people.filter(person => person.holding).map(person => person.tag))).size;
	return h("main", {},
		h("div", { class: "top" },
			h("div", {},
				h("h1", {}, "All queues"),
				h("p", { class: "muted" }, `${plural(state.waiting, "person", "people")} waiting in ${plural(state.queues.length, "queue", "queues")}, ${calls} being called, ${holding} holding`)
			),
			searchBox(),
			button("New queue", openNewQueue, { class: "outline", "data-key": "new-queue" })
		),
		h("div", { class: "queues" }, state.queues.map(queueCard)),
		!state.queues.length && h("p", { class: "muted" }, "There are no queues yet. Press New queue to add one.")
	);
}

const searchBox = () => h("input", {
	type: "search", "aria-label": "Find a person", placeholder: "Find a person", value: search, "data-key": "search",
	oninput: event => { search = event.target.value; render(); },
});

const matches = person => {
	const text = search.trim().toLowerCase();
	return !text || person.name.toLowerCase().includes(text) || person.tag?.toLowerCase().includes(text);
};

function queueCard(queue) {
	const count = queue.people.length;
	const meta = [
		count ? `${count}${queue.size ? ` of ${queue.size}` : ""} waiting` : "Empty",
		queue.long && "long queue note on",
		queue.locked && "locked",
	].filter(Boolean).join(", ");
	const swatch = h("span", { class: "swatch", "aria-hidden": "true" });
	if (/^#[0-9a-f]{6}$/i.test(queue.color)) swatch.style.background = queue.color;
	const settings = button("", () => openSettings(queue), { class: "icon", "aria-label": `Settings for ${queue.name}`, "data-key": `settings-${queue.id}` });
	settings.innerHTML = SETTINGS_ICON;

	const people = queue.people.map((person, index) => ({ person, index })).filter(({ person }) => matches(person));
	const removed = queue.removed.filter(matches);
	return h("section", { class: "queue", "aria-label": queue.name },
		h("div", { class: "queue-top" },
			h("div", { class: "queue-title" }, h("div", {}, h("h2", {}, swatch, queue.name), h("p", { class: "muted small" }, meta)), settings),
			queue.call
				? h("div", { class: "calling" },
					h("span", {}, "Waiting for ", h("b", {}, queue.call.name), ` to answer. Party is in channel ${queue.call.channel}.`),
					button("Cancel call", () => act({ type: "cancelCall", queueId: queue.id }), { "data-key": `cancel-${queue.id}` }))
				: button("Call next", () => openCall(queue), { class: "primary", disabled: !queue.next, "data-key": `call-${queue.id}` })
		),
		people.length
			? h("ol", { class: "people" }, people.map(({ person, index }) => personRow(queue, person, index)))
			: h("p", { class: "empty" }, search.trim() && count ? "No match in this queue." : "Nobody is waiting."),
		queue.onTheWay.length > 0 && h("div", { class: "extra" }, h("h3", {}, "On their way"), queue.onTheWay.map(person => h("div", {},
			h("span", { class: "who" }, h("b", {}, person.name), h("span", {}, `Channel ${person.channel}`)),
			button("Put back", () => act({ type: "putBack", acceptedId: person.id }), { "aria-label": `Put ${person.name} back in ${queue.name}`, "data-key": `back-${person.id}` })
		))),
		removed.length > 0 && h("div", { class: "extra" }, h("h3", {}, "Recently removed"), removed.map(person => h("div", {},
			h("span", { class: "who" },
				h("b", {}, person.name),
				h("span", { class: "why" }, person.why),
				h("span", {}, ago(person.ago) + (person.rejoined ? ", joined again since" : ""))),
			button("Restore", () => act({ type: "restore", archivedId: person.id }), { class: "restore", "aria-label": `Restore ${person.name} to ${queue.name}`, "data-key": `restore-${person.id}` })
		)))
	);
}

function personRow(queue, person, index) {
	const isOpen = openPerson === person.id;
	const [note, kind] =
		queue.call?.memberId === person.id ? ["Being called", "called"] :
			person.holding ? [`Holding for ${person.holding}`, "holding"] :
				person.priority ? [`Priority, @${person.tag}`, "priority"] :
					[person.tag && `@${person.tag}`, ""];
	const move = direction => act({ type: "move", memberId: person.id, direction });
	return h("li", { class: isOpen ? "open" : "" },
		h("button", {
			type: "button", class: "person", "aria-expanded": String(isOpen), "data-key": `person-${person.id}`,
			onclick: () => { openPerson = isOpen ? null : person.id; render(); },
		},
		h("span", { class: "pos" }, String(index + 1)),
		h("span", { class: "who" }, h("b", {}, person.name), h("span", { class: kind }, note)),
		h("span", { class: "wait" }, duration(person.wait))
		),
		isOpen && person.message && h("p", { class: "person-message" }, person.message),
		isOpen && h("div", { class: "person-actions" },
			button("Move up", () => move("up"), { disabled: index === 0, "data-key": `up-${person.id}` }),
			button("Move down", () => move("down"), { disabled: index === queue.people.length - 1, "data-key": `down-${person.id}` }),
			button("Remove", () => act({ type: "remove", memberId: person.id }), { class: "danger", "data-key": `remove-${person.id}` })
		)
	);
}

// ====================================================================
//                              Calendar
// ====================================================================

let lanes = 3; // bars per week before "+2 more", set to as many as fit

// Days are YYYY-MM-DD text, which sorts correctly. UTC keeps them from shifting with the viewer's timezone.
const addDays = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const weekday = date => new Date(date).getUTCDay();
const formatDate = (date, options) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(new Date(date));
const longDate = date => formatDate(date, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const shortDate = date => formatDate(date, { weekday: "short", month: "short", day: "numeric" });
const isAway = (entry, date) => entry.start <= date && date < entry.back;

/** Shows as many bars per week as there's room for. Returns true if that meant drawing the page again. */
function fitLanes() {
	const week = app.querySelector(".week");
	if (!week) return false;
	const fitting = Math.max(1, Math.floor((week.clientHeight - 26) / 20));
	if (fitting === lanes) return false;
	lanes = fitting;
	render();
	return true;
}
window.addEventListener("resize", fitLanes);

function changeMonth(by) {
	const [year, number] = month.split("-").map(Number);
	month = new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7);
	render();
}

function awayPage() {
	if (!away) return h("main", {}, h("h1", {}, "Time away"), h("p", { class: "muted" }, "Loading..."));
	month ??= away.today.slice(0, 7);
	day ??= away.today;
	const entries = away.entries.filter(matches);
	const awayToday = away.entries.filter(entry => isAway(entry, away.today)).length;

	const weeks = [];
	const first = `${month}-01`;
	for (let start = addDays(first, -weekday(first)); start < first || start.startsWith(month); start = addDays(start, 7)) weeks.push(start);

	return h("main", {},
		h("div", { class: "top" },
			h("div", {}, h("h1", {}, "Time away"), h("p", { class: "muted small" }, `${plural(awayToday, "person", "people")} away today `,
				h("span", { class: "legend" }, h("i"), "Unavailable ", h("i", { class: "limited" }), "Limited"))),
			h("div", { class: "month" },
				h("h2", { "aria-live": "polite" }, formatDate(first, { month: "long", year: "numeric" })),
				button("Previous", () => changeMonth(-1), { "aria-label": "Previous month", "data-key": "previous-month" }),
				button("Today", () => { month = away.today.slice(0, 7); day = away.today; render(); }, { "data-key": "today" }),
				button("Next", () => changeMonth(1), { "aria-label": "Next month", "data-key": "next-month" })
			),
			searchBox()
		),
		!away.entries.length && h("p", { class: "empty" }, "Nobody has added time away yet. People add it with /away add, or with the form an admin posts using /away-admin channel."),
		h("div", { class: "away" },
			h("section", { class: "calendar", "aria-label": "Calendar" },
				h("div", { class: "weekdays", "aria-hidden": "true" }, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(name => h("span", {}, name))),
				h("div", { class: "weeks" }, weeks.map(start => weekRow(start, entries)))
			),
			awayList(entries)
		)
	);
}

function weekRow(start, entries) {
	const days = [0, 1, 2, 3, 4, 5, 6].map(offset => addDays(start, offset));
	const freeFrom = []; // for each lane, the first day it's free again
	const hidden = new Map();
	const bars = [];
	for (const entry of entries) {
		const from = entry.start > start ? entry.start : start;
		const until = entry.back < addDays(start, 7) ? entry.back : addDays(start, 7);
		if (from >= until) continue;
		let lane = freeFrom.findIndex(free => free <= from);
		if (lane === -1) lane = freeFrom.length;
		freeFrom[lane] = until;
		if (lane >= lanes) {
			days.filter(date => isAway(entry, date)).forEach(date => hidden.set(date, (hidden.get(date) ?? 0) + 1));
			continue;
		}
		// The days themselves are the buttons, and say how many people are away
		const bar = h("span", {
			class: `bar${entry.limited ? " limited" : ""}${entry.start < start ? " from-before" : ""}${entry.back > until ? " goes-on" : ""}`,
			"aria-hidden": "true",
		}, entry.name);
		bar.style.gridRow = lane + 2;
		bar.style.gridColumn = `${days.indexOf(from) + 1} / span ${days.filter(date => date >= from && date < until).length}`;
		bars.push(bar);
	}
	const cells = days.map((date, index) => {
		const count = entries.filter(entry => isAway(entry, date)).length;
		const cell = h("button", {
			type: "button", "data-key": `day-${date}`,
			class: `day${date.startsWith(month) ? "" : " other"}${date === away.today ? " today" : ""}`,
			"aria-pressed": String(date === day && !search.trim()),
			"aria-label": `${longDate(date)}, ${count} away`,
			onclick: () => { day = date; search = ""; render(); },
		}, h("span", {}, String(Number(date.slice(8)))));
		cell.style.gridColumn = index + 1;
		return cell;
	});
	const more = [...hidden].map(([date, count]) => {
		const label = h("span", { class: "more", "aria-hidden": "true" }, `+${count}`, h("span", {}, " more"));
		label.style.gridColumn = days.indexOf(date) + 1;
		return label;
	});
	const week = h("div", { class: "week" }, cells, bars, more);
	week.style.gridTemplateRows = `26px repeat(${lanes}, 20px) minmax(0, 1fr)`;
	return week;
}

/** Who's away on the chosen day, or everything for the people who match the search. */
function awayList(entries) {
	const searching = search.trim();
	const list = searching ? entries : entries.filter(entry => isAway(entry, day)).sort((a, b) => a.limited - b.limited || a.name.localeCompare(b.name));
	return h("section", { class: "away-list", "aria-label": "Who's away" },
		h("h2", {}, searching ? "Search results" : longDate(day)),
		h("p", { class: "muted" }, searching ? plural(list.length, "absence", "absences") : list.length ? `${list.length} away` : "Nobody has said they're away."),
		h("ol", {}, list.map(entry => h("li", {},
			h("div", {}, h("b", {}, entry.name), h("span", { class: `bar${entry.limited ? " limited" : ""}` }, entry.limited ? "Limited" : "Unavailable")),
			h("span", { class: "muted small" }, `@${entry.tag}`),
			h("span", { class: "small" }, `${shortDate(entry.start)}, back ${shortDate(entry.back)}`)
		)))
	);
}

// ====================================================================
//                              Dialogs
// ====================================================================

/** `content` is called with a function that shows a problem. */
function openDialog({ title, wide, content, submitLabel, onsubmit }) {
	const error = h("p", { class: "error", role: "alert" });
	const submit = h("button", { type: "submit", class: "primary" }, submitLabel);
	const heading = h("h2", { id: "dialog-title" }, title);
	dialog.className = wide ? "wide" : "";
	dialog.setAttribute("aria-labelledby", "dialog-title");
	dialog.replaceChildren(h("form", {
		novalidate: true,
		onsubmit: async event => {
			event.preventDefault();
			submit.disabled = true;
			error.textContent = "";
			await onsubmit(message => { error.textContent = message; });
			submit.disabled = false;
		},
	}, heading, content, error, h("div", { class: "buttons" }, button("Cancel", () => dialog.close(), { class: "outline" }), submit)));
	if (!dialog.open) dialog.showModal();
}

function openCall(queue) {
	const channel = h("input", { type: "text", maxlength: 50, placeholder: "For example 12", autofocus: true });
	openDialog({
		title: `Call ${queue.next.name} for ${queue.name}`,
		submitLabel: "Call",
		content: h("label", { class: "stack" },
			h("span", {}, "Which channel should they go to?"), channel,
			h("span", { class: "muted small" }, "They'll only see this after pressing On my way in Discord.")),
		onsubmit: showError => act({ type: "call", queueId: queue.id, memberId: queue.next.id, channel: channel.value }, showError),
	});
}

function openNewQueue() {
	const name = h("input", { type: "text", maxlength: 100, autofocus: true });
	const channel = h("select", {}, state.channels.map(([value, label]) => h("option", { value }, label)));
	openDialog({
		title: "New queue",
		submitLabel: "Add queue",
		content: [
			h("label", { class: "stack" }, h("span", {}, "Queue name"), name),
			h("label", { class: "stack" }, h("span", {}, "Discord channel to show it in"), channel),
		],
		onsubmit: showError => act({ type: "addQueue", name: name.value, channelId: channel.value }, showError),
	});
}

/** `queue` is null for the settings of the whole bot. */
function openSettings(queue) {
	const groups = queue ? state.queueFields : state.botFields;
	const original = queue ? queue.settings : state.botSettings;
	const draft = { ...original };
	const tabs = h("div", { class: "tabs", role: "group", "aria-label": "Setting groups" });
	const fields = h("div", { class: "fields" });
	let sure = false;

	function show(name) {
		sure = false;
		tabs.replaceChildren(...groups.map(group => button(group.name, () => {
			show(group.name);
			tabs.querySelector('[aria-pressed="true"]').focus();
		}, { "aria-pressed": String(group.name === name) })));
		fields.replaceChildren(...groups.find(group => group.name === name).fields.map(field => fieldRow(field, draft)));
		if (queue && name === "General") fields.append(deleteRow());
		fields.scrollTop = 0;
	}

	function deleteRow() {
		return h("div", { class: "field" },
			h("span", {}, "Delete this queue", h("small", {}, "Everyone waiting in it is removed. This can't be undone.")),
			button("Delete queue", event => {
				if (sure) {
					act({ type: "deleteQueue", queueId: queue.id });
					return;
				}
				sure = true;
				event.target.textContent = "Press again to delete";
			}, { class: "danger" }));
	}

	show(groups[0].name);
	openDialog({
		title: queue ? `${queue.name} settings` : "Bot settings",
		wide: true,
		submitLabel: "Save",
		content: [tabs, fields],
		onsubmit: showError => {
			// Only what was changed, so this can't overwrite someone else's changes
			const values = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== original[key]));
			const body = queue ? { type: "saveQueue", queueId: queue.id, values } : { type: "saveBot", values };
			return act(body, (message, group) => {
				if (group) show(group);
				showError(message);
			});
		},
	});
}

function fieldRow(field, draft) {
	const { key, type, label, hint, options, placeholder, min, max } = field;
	const value = draft[key];
	const input =
		type === "toggle" ? h("input", { type: "checkbox", checked: value, onchange: event => { draft[key] = event.target.checked; } }) :
			type === "number" ? h("input", {
				type: "number", min: min ?? 0, max, value,
				oninput: event => { draft[key] = event.target.value === "" ? "" : Number(event.target.value); },
			}) :
				type === "select" ? h("select", { onchange: event => { draft[key] = event.target.value; } },
					!options.some(([id]) => id === value) && h("option", { value, selected: true }, "No longer available"),
					options.map(([id, name]) => h("option", { value: id, selected: id === value }, name))) :
					h("input", { type: "text", maxlength: max, placeholder, value, oninput: event => { draft[key] = event.target.value; } });
	return h("label", { class: "field" }, h("span", {}, label, hint && h("small", {}, hint)), input);
}

// Clicking outside closes it, like Escape does
dialog.addEventListener("mousedown", event => {
	if (event.target === dialog) dialog.close();
});

poll();
