import { busyTimes, button, DAY_NAMES, duration, h, plural, queueFilter, waitTimes } from "/shared.js";

const POLL_MS = 3000;
const SETTINGS_ICON = '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"></path><circle cx="16" cy="7" r="3"></circle><circle cx="8" cy="17" r="3"></circle></svg>';

const app = document.getElementById("app");
const dialog = document.getElementById("dialog");
const toastArea = document.getElementById("toast");

let state; // what the bot last sent
let away; // the same for the calendar. This and the ones below are only loaded while that page is open.
let access;
let statistics;
let blacklist;
let person;
let lastJson = "";
let loggedOut = false;
let offline = false;
let view = "queues";
let search = "";
let openPerson = null;
let month = null; // YYYY-MM
let day = null; // YYYY-MM-DD
let busy = false;
let accessQueue = null; // null = all queues
let days = 7;
let gridQueue = null; // the queue in the statistics grids, null = all queues
let shownPerson = null; // the id of the person whose page is open
let peopleSearch = "";
let showDeclined = false;
const openOthers = new Set(); // which reports show the others about the same player
let category = ""; // on the blacklist, "" = all of them
let foundPeople = null; // null = nothing searched for yet

const NO_FILTERS = { type: "", who: "", days: "90", search: "", pages: 1 };
let changeLog;
let logFilters = NO_FILTERS;
let selectTime = 0; // when they last touched a dropdown

const PAGES = {
	log: { path: () => `/api/log?${new URLSearchParams(logFilters)}`, store: result => { changeLog = result; } },
	away: { path: () => "/api/away", store: result => { away = result; } },
	blacklist: { path: () => "/api/blacklist", store: result => { blacklist = result; } },
	access: { path: () => "/api/access", store: result => { access = result; } },
	statistics: { path: () => `/api/statistics?days=${days}&queue=${gridQueue ?? ""}`, store: result => { statistics = result; } },
	people: { path: () => shownPerson && `/api/person?id=${shownPerson}`, store: result => { person = result; } },
};

// Everything goes through here, and text is only ever added as text, so names can't add anything to the page

const ago = minutes => (minutes < 1 ? "Just now" : `${duration(minutes)} ago`);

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
		const page = PAGES[view];
		const path = page?.path();
		const result = path ? await request(path) : null;
		if (path !== (PAGES[view]?.path() ?? path)) return; // they've gone to another page since
		const json = JSON.stringify([path, next, result]);
		if (json === lastJson && !offline) return;
		// Redrawing would close a dropdown they've just opened, so wait a bit
		if (Date.now() - selectTime < 8000) return;
		lastJson = json;
		state = next;
		if (result) page.store(result);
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
	// The page is redrawn when something changes, so remember where the keyboard was and how far everything was scrolled
	const focused = document.activeElement?.dataset?.key;
	const caret = document.activeElement?.selectionStart;
	const { scrollX, scrollY } = window;
	const getScrollable = () => [...app.querySelectorAll(".away-list, .scroll-x, .scroll-y")];
	const scrolled = getScrollable().map(({ scrollTop, scrollLeft }) => ({ scrollTop, scrollLeft }));
	app.className = view === "away" && !loggedOut ? "fit" : "";
	if (loggedOut) app.replaceChildren(loginPage());
	else if (state) app.replaceChildren(...page());
	else if (offline) app.replaceChildren(h("p", { class: "loading" }, "I can't reach the bot. Check that it's running."));
	if (focused) {
		const element = app.querySelector(`[data-key="${CSS.escape(focused)}"]`);
		element?.focus({ preventScroll: true }); // otherwise the page jumps to it
		if (caret !== undefined && caret !== null && element?.type === "search") element.setSelectionRange(caret, caret);
	}
	fitLanes();
	getScrollable().forEach((element, index) => Object.assign(element, scrolled[index]));
	window.scrollTo(scrollX, scrollY);
}

function loginPage() {
	const problem = new URLSearchParams(location.search).get("problem");
	return h("div", { class: "login" },
		h("span", { class: "brand" }, "Envy Queue Bot"),
		h("p", { class: "muted" }, "For queue admins only."),
		problem === "access" && h("p", { class: "problem", role: "alert" }, "You don't have access. Only people on the bot's admin list can use this site."),
		problem === "login" && h("p", { class: "problem", role: "alert" }, "The login didn't work. Try again. If it keeps happening, check the bot's log."),
		h("a", { href: "/login" }, "Log in with Discord"),
		h("p", { class: "muted small" }, "Looking for the queue times? ", h("a", { class: "plain", href: "/times" }, "Open queue times"))
	);
}

function page() {
	const tab = (name, label) => button(label, () => openPage(name), { "aria-pressed": String(view === name), "data-key": `tab-${name}` });
	return [
		h("header", {},
			h("span", { class: "brand" }, "Envy Queue Bot"),
			h("nav", { "aria-label": "Pages" }, 
				tab("queues", "Queues"), tab("people", "People"), tab("away", "Absences"), tab("blacklist", "Blacklist"), tab("access", "Access"), tab("statistics", "Statistics"), tab("log", "Change log"),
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
		{ queues: queuesPage, people: peoplePage, away: awayPage, blacklist: blacklistPage, access: accessPage, statistics: statisticsPage, log: logPage }[view](),
	].filter(Boolean);
}

function openPage(name) {
	view = name;
	search = "";
	shownPerson = null;
	render();
	window.scrollTo(0, 0);
	refresh();
}

function openPersonPage(user) {
	view = "people";
	search = "";
	shownPerson = user;
	if (person?.user !== user) person = undefined;
	render();
	window.scrollTo(0, 0);
	refresh();
}

app.addEventListener("pointerdown", event => { if (event.target.closest("select")) selectTime = Date.now(); });
app.addEventListener("keydown", event => { if (event.target.closest("select")) selectTime = Date.now(); });
app.addEventListener("change", () => { selectTime = 0; }, true); // before the dropdown's own handler

async function logOut() {
	await request("/api/logout", {}).catch(() => null);
	loggedOut = true;
	history.replaceState(null, "", "/");
	render();
}

async function changeServer(id) {
	await request("/api/server", { id }).catch(error => showToast(error.message));
	away = access = blacklist = statistics = person = changeLog = undefined;
	logFilters = NO_FILTERS;
	accessQueue = gridQueue = shownPerson = foundPeople = null;
	peopleSearch = "";
	await refresh();
}

const LOG_TYPES = [["", "Everything"], ["calls", "Calls"], ["people", "People"], ["access", "Access"], ["blacklist", "Blacklist"], ["settings", "Settings"], ["missed", "Missed"]];
const LOG_PERIODS = [["1", "Last 24 hours"], ["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"]];

let logTimer;
/** `wait` is for typing, so it doesn't search for every letter. */
function filterLog(changes, wait = 0) {
	logFilters = { ...logFilters, pages: 1, ...changes };
	clearTimeout(logTimer);
	logTimer = setTimeout(refresh, wait);
	render();
}

function logPage() {
	const { type, search: text, pages } = logFilters;
	const isFiltered = JSON.stringify({ ...logFilters, pages: 1 }) !== JSON.stringify(NO_FILTERS);
	const select = (label, key, options) => h("select", {
		"aria-label": label, "data-key": `log-${key}`, onchange: event => filterLog({ [key]: event.target.value }),
	}, options.map(([value, name]) => h("option", { value, selected: value === logFilters[key] }, name)));
	const admins = changeLog?.admins ?? [];
	return h("main", {},
		h("h1", {}, "Change log"),
		h("p", { class: "muted" }, "What admins have changed here and who the bot has removed, newest first."),
		h("div", { class: "log-filters" },
			h("div", { class: "tabs", role: "group", "aria-label": "What kind of change" }, LOG_TYPES.map(([value, label]) =>
				button(label, () => filterLog({ type: value }), { "aria-pressed": String(type === value), "data-key": `log-type-${value}` }))),
			h("div", { class: "log-fields" },
				h("input", {
					type: "search", "aria-label": "Search the change log", placeholder: "Person or queue", value: text, "data-key": "log-search",
					oninput: event => filterLog({ search: event.target.value }, 300),
				}),
				select("Who did it", "who", [["", "Anyone"], ["bot", "The bot"], ...admins]),
				select("Period", "days", LOG_PERIODS),
				isFiltered && button("Clear filters", () => filterLog(NO_FILTERS), { class: "outline", "data-key": "log-clear" })
			)
		),
		!changeLog ? h("p", { class: "muted" }, "Loading...") : [
			h("p", { class: "muted small", role: "status" }, plural(changeLog.total, "entry", "entries")),
			changeLog.entries.length
				? h("ol", { class: "log" }, changeLog.entries.map(entry => h("li", {},
					h("time", { datetime: new Date(entry.time).toISOString(), title: new Date(entry.time).toLocaleString() }, ago(Math.floor((Date.now() - entry.time) / 60_000))),
					h("span", {}, entry.who !== "Queue Bot" && h("b", {}, `${entry.who} `), entry.what)
				)))
				: h("p", { class: "empty" }, isFiltered ? "Nothing matches these filters." : "Nothing yet."),
			changeLog.total > changeLog.entries.length && button("Show more", () => filterLog({ pages: pages + 1 }), { class: "outline", "data-key": "log-more" }),
		]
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
			h("span", { class: "who" }, personLink(person), h("span", {}, `Channel ${person.channel}`)),
			button("Put back", () => act({ type: "putBack", acceptedId: person.id }), { "aria-label": `Put ${person.name} back in ${queue.name}`, "data-key": `back-${person.id}` })
		))),
		removed.length > 0 && h("div", { class: "extra" }, h("h3", {}, "Recently removed"), removed.map(person => h("div", {},
			h("span", { class: "who" },
				personLink(person),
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
			person.holding ? [`Holding for ${person.holding}, ${duration(person.holdLeft)} left`, "holding"] :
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
			button("Remove", () => act({ type: "remove", memberId: person.id }), { class: "danger", "data-key": `remove-${person.id}` }),
			person.holding && holdButtons(person.user),
			button("See details", () => openPersonPage(person.user), { "data-key": `details-${person.id}` })
		)
	);
}

const personLink = ({ user, name }) => button(name, () => openPersonPage(user), { class: "link", "aria-label": `See details for ${name}` });

const holdButtons = user => [
	button(`Add ${state.holdMinutes}m to hold`, () => act({ type: "extendHold", userId: user }), { "data-key": `extend-${user}` }),
	button("End hold", () => act({ type: "endHold", userId: user }), { "data-key": `end-hold-${user}` }),
];

// ====================================================================
//                               People
// ====================================================================

const dateTime = time => new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

let searchTimer;
let searchCount = 0;
/** Calls `onResult` with the people found, null for no search, or a problem as text. */
function findPeople(text, onResult) {
	clearTimeout(searchTimer);
	const count = ++searchCount; // so a slow answer can't replace a newer one
	if (!text.trim()) {
		onResult(null);
		return;
	}
	searchTimer = setTimeout(async () => {
		const result = await request(`/api/people?search=${encodeURIComponent(text)}`).then(({ people }) => people, error => (error.known ? error.message : "I couldn't reach the bot."));
		if (count === searchCount) onResult(result);
	}, 300);
}

function peoplePage() {
	if (shownPerson) return personPage();
	return h("main", {},
		h("div", { class: "top" },
			h("div", {}, h("h1", {}, "People"), h("p", { class: "muted" }, "Look someone up to see their queues, missed calls, holds and absences.")),
			h("input", {
				type: "search", "aria-label": "Find someone in the server", placeholder: "Start of their name", value: peopleSearch, "data-key": "people-search",
				oninput: event => {
					peopleSearch = event.target.value;
					findPeople(peopleSearch, result => { foundPeople = result; if (view === "people") render(); });
				},
			})
		),
		typeof foundPeople === "string" ? h("p", { class: "error", role: "alert" }, foundPeople) :
			foundPeople && (foundPeople.length
				? h("ul", { class: "found" }, foundPeople.map(found => h("li", {},
					button([h("b", {}, found.name), h("span", { class: "muted small" }, `@${found.tag}`)], () => openPersonPage(found.user), { "data-key": `found-${found.user}` }))))
				: h("p", { class: "muted" }, "Nobody's name starts with that. Try their Discord username."))
	);
}

function personPage() {
	const back = button("Back to search", () => { shownPerson = null; render(); }, { class: "outline", "data-key": "back" });
	if (!person) return h("main", {}, h("div", { class: "top" }, h("div", {}, h("h1", {}, "Loading...")), back));
	const { missedCalls, missedChecks, hold } = person;
	return h("main", {},
		h("div", { class: "top" },
			h("div", {}, h("h1", {}, person.name), h("p", { class: "muted" }, [person.tag && `@${person.tag}`, person.callDmsOff && "call DMs are off"].filter(Boolean).join(", "))),
			back
		),
		h("div", { class: "tiles" },
			tile("Missed calls", missedCalls.week, `in 7 days, ${missedCalls.total} in total`),
			tile("Missed activity checks", missedChecks.month, `in 30 days, ${missedChecks.total} in total`),
			tile("Holds used", person.maxHolds ? `${person.holdsUsed} of ${person.maxHolds}` : person.holdsUsed, person.maxHolds ? `in the last ${person.holdInterval}` : "holds are turned off")
		),
		hold && h("div", { class: "calling hold-now" },
			h("span", {}, "Holding for ", h("b", {}, hold.covering), `, ${duration(hold.left)} left`),
			h("div", {}, holdButtons(person.user))),
		h("div", { class: "cards" },
			h("section", { class: "card" },
				h("h2", {}, "Last 24 hours"),
				person.log.length > 1 && h("p", { class: "muted small" }, `${person.log.length} actions, newest first`),
				person.log.length
					? h("ul", { class: "scroll-y", tabindex: 0, "aria-label": "What they did with the bot in the last 24 hours" }, person.log.map(entry => h("li", {},
						h("span", {}, entry.what), h("time", { class: "muted small", datetime: new Date(entry.time).toISOString() }, dateTime(entry.time)))))
					: h("p", { class: "muted" }, "Nothing with the bot.")),
			card("Queues", person.queues, "Not in any queue.", queue => [
				h("b", {}, `${queue.name}, number ${queue.position}`),
				h("span", { class: "muted small" }, `Waiting ${duration(queue.wait)}${queue.priority ? ", has priority" : ""}`),
				queue.message && h("span", { class: "small" }, queue.message),
			]),
			card("Missed", person.missed, "Hasn't missed a call or activity check.", missed => [
				h("b", {}, missed.call ? "Missed a call" : "Missed an activity check"),
				h("span", { class: "small" }, missed.queues),
				h("span", { class: "muted small" }, dateTime(missed.time) + (missed.by ? `, called by ${missed.by}` : "")),
			]),
			card("Holds, last 30 days", person.holds, "No holds.", held => [
				h("b", {}, `For ${held.covering}`), h("span", { class: "muted small" }, dateTime(held.time)),
			]),
			card("Absences", person.away, "Hasn't added any absences.", entry => [
				h("b", {}, `${shortDate(entry.start)}, back ${shortDate(entry.back)}`), h("span", { class: "muted small" }, entry.limited ? "Limited" : "Unavailable"),
			])
		)
	);
}

const tile = (label, value, note) => h("div", { class: "tile" }, h("span", {}, label), h("b", {}, String(value)), h("span", { class: "muted small" }, note));

const card = (title, rows, empty, describe) => h("section", { class: "card" },
	h("h2", {}, title),
	rows.length ? h("ul", {}, rows.map(row => h("li", {}, describe(row)))) : h("p", { class: "muted" }, empty));

// ====================================================================
//                        Access and schedules
// ====================================================================

const LISTS = {
	Priority: { title: "Priority", hint: "These people go ahead of everyone else, all the time or at certain times. Lower numbers go first.", empty: "Nobody has priority." },
	Blacklist: { title: "Blocked from a queue", hint: "These Discord accounts or roles can't join. To keep a player out of every queue, use the Blacklist page.", empty: "Nobody is blocked." },
	Whitelist: { title: "Whitelist", hint: "If anyone is on this list, only they can join.", empty: "Everyone can join." },
};

function accessPage() {
	if (!access) return h("main", {}, h("h1", {}, "Access and schedules"), h("p", { class: "muted" }, "Loading..."));
	if (accessQueue && !state.queues.some(queue => queue.id === accessQueue)) accessQueue = null;
	const queueName = id => state.queues.find(queue => queue.id === id)?.name;
	const shown = rows => rows.filter(row => !accessQueue || row.queueId === accessQueue);
	const pick = (id, label) => button(label, () => { accessQueue = id; render(); }, { "aria-pressed": String(accessQueue === id), "data-key": `access-${id}` });
	const inQueue = row => !accessQueue && h("span", { class: "small" }, queueName(row.queueId));

	const listCard = (kind, rows) => accessCard(LISTS[kind].title, LISTS[kind].hint, () => openAccess(kind), shown(rows), LISTS[kind].empty, row => ({
		label: `${row.name} in ${queueName(row.queueId)}`,
		text: [
			h("b", {}, row.name),
			inQueue(row),
			row.times && h("span", { class: "small" }, describeTimes(row.times)),
			h("span", { class: "muted small" }, [
				row.times && (row.isOn ? "on now" : "off now"),
				row.isRole ? "Role" : row.tag && `@${row.tag}`,
				kind === "Priority" && `order ${row.order}`,
				row.scheduled && "added by a schedule",
				row.reason,
			].filter(Boolean).join(", ")),
		],
		edit: kind === "Priority" && (() => openAccess(kind, row)),
		remove: { type: row.times ? "removeTimes" : `remove${kind}`, id: row.id },
	}));

	return h("main", {},
		h("div", { class: "top" }, h("div", {}, h("h1", {}, "Access and schedules"), h("p", { class: "muted" }, "Who goes first, who can join, who runs the bot, and what happens by itself."))),
		h("div", { class: "tabs queue-tabs", role: "group", "aria-label": "Queue" }, pick(null, "All queues"), state.queues.map(queue => pick(queue.id, queue.name))),
		h("div", { class: "cards" },
			listCard("Priority", [...access.priority, ...access.times].sort((a, b) => a.order - b.order)),
			accessCard("Schedules", "These run by themselves at the times shown. For a role that should have priority at certain times, use Priority.", () => openSchedule(), shown(access.schedules), "Nothing is scheduled.", row => ({
				label: `${row.what} in ${queueName(row.queueId)}`,
				text: [
					h("b", {}, row.what + (row.who ? `: ${row.who}` : "")),
					inQueue(row),
					h("span", { class: "small" }, describeWhen(row)),
					h("span", { class: "muted small" }, [timezoneName(row.timezone), row.order !== null && `order ${row.order}`, row.reason].filter(Boolean).join(", ")),
				],
				edit: () => openSchedule(row),
				remove: { type: "removeSchedule", id: row.id },
			})),
			listCard("Blacklist", access.blacklist),
			listCard("Whitelist", access.whitelist),
			accessCard("Bot admins", "For every queue. People with Discord's Administrator permission always have access.", () => openAccess("Admin"), access.admins, "Only Discord administrators.", row => ({
				label: row.name,
				text: [h("b", {}, row.name), h("span", { class: "muted small" }, row.isRole ? "Role" : row.tag && `@${row.tag}`)],
				remove: { type: "removeAdmin", id: row.id },
			}))
		)
	);
}

function accessCard(title, hint, add, rows, empty, describe) {
	return h("section", { class: "card" },
		h("div", { class: "card-top" }, h("h2", {}, title), button("Add", add, { "aria-label": `Add to ${title}`, "data-key": `add-${title}` })),
		h("p", { class: "muted small" }, hint),
		rows.length
			? h("ul", {}, rows.map(row => {
				const { label, text, edit, remove } = describe(row);
				return h("li", { class: "with-buttons" }, h("div", {}, text), h("div", { class: "row-buttons" },
					edit && button("Edit", edit, { "aria-label": `Edit ${label}`, "data-key": `edit-${title}-${row.id}` }),
					button("Remove", () => act(remove), { "aria-label": `Remove ${label}`, "data-key": `remove-${title}-${row.id}` })));
			}))
			: h("p", { class: "none" }, empty)
	);
}

const timezoneName = value => access.timezones.find(([id]) => id === value)?.[1] ?? value;

/** Reads schedules that are just a time and days of the week. Others are edited as text. */
function readCron(cron) {
	const [minute, hour, date, monthNumber, weekdays] = cron.trim().split(/\s+/);
	if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || date !== "*" || monthNumber !== "*" || !/^(\*|[0-7](,[0-7])*)$/.test(weekdays)) return null;
	return {
		time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`,
		days: weekdays === "*" ? [0, 1, 2, 3, 4, 5, 6] : [...new Set(weekdays.split(",").map(number => Number(number) % 7))].sort(),
	};
}

function describeWhen(row) {
	const simple = readCron(row.cron);
	if (!simple) return row.when;
	return `${listDays(simple.days)} at ${clockTime(simple.time)}`;
}

const clockTime = time => new Date(`2020-01-01T${time}`).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const listDays = days => (days.length === 7 ? "Every day" : days.map(index => DAY_NAMES[index]).join(", "));
const LATER = ["the same day", "the next day", "2 days later", "3 days later", "4 days later", "5 days later", "6 days later", "7 days later"];

function describeTimes({ days, start, end, later, timezone }) {
	const zone = timezoneName(timezone);
	if (days.length === 1 && later) return `${DAY_NAMES[days[0]]} ${clockTime(start)} to ${DAY_NAMES[(days[0] + later) % 7]} ${clockTime(end)} (${zone})`;
	return `${listDays(days)}, ${clockTime(start)} to ${clockTime(end)}${later ? ` ${LATER[later]}` : ""} (${zone})`;
}

function dayPicker(days) {
	const boxes = DAY_NAMES.map((name, index) => h("input", { type: "checkbox", value: index, checked: days.includes(index) }));
	return {
		get: () => boxes.filter(box => box.checked).map(box => Number(box.value)),
		element: h("fieldset", {}, h("legend", {}, "Days"), h("div", { class: "checks" }, boxes.map((box, index) => h("label", {}, box, DAY_NAMES[index]))),
			button("Every day", () => boxes.forEach(box => { box.checked = true; }), { class: "small-button" })),
	};
}

function timezoneSelect(chosen) {
	// A new one starts with the timezone of whoever is adding it
	const own = Intl.DateTimeFormat().resolvedOptions().timeZone.toLowerCase();
	const zone = chosen ?? (access.timezones.some(([id]) => id === own) ? own : access.defaultTimezone);
	return h("select", {}, access.timezones.map(([value, label]) => h("option", { value, selected: value === zone }, label)));
}

const channelSelect = chosen => h("select", {}, access.channels.map(([value, label]) => h("option", { value, selected: value === (chosen ?? "") }, label)));

/** Priority all the time, or between a start and an end on some days. */
function timesPicker(times) {
	const mode = h("select", { onchange: () => update() },
		h("option", { value: "always", selected: !times }, "All the time"), h("option", { value: "times", selected: Boolean(times) }, "Only at certain times"));
	const days = dayPicker(times?.days ?? []);
	const start = h("input", { type: "time", value: times?.start ?? "18:00", onchange: () => update() });
	const end = h("input", { type: "time", value: times?.end ?? "22:00", onchange: () => update() });
	const later = h("select", { "aria-label": "Which day it ends" }, LATER.map((label, index) => h("option", { value: index, selected: index === (times?.later ?? 0) }, label)));
	const timezone = timezoneSelect(times?.timezone);
	const channel = channelSelect(times?.channelId);
	const fields = h("div", { class: "stack times" }, days.element, labelled("Starts at", start),
		h("div", { class: "stack" }, labelled("Ends at", end), later, h("span", { class: "muted small" }, "For a whole weekend, tick Fri and choose 2 days later")),
		labelled("Timezone", timezone), labelled("Post a message when it starts and ends", channel));
	function update() {
		fields.hidden = mode.value === "always";
		// Ending at 2am means the next day
		if (later.value === "0" && end.value && end.value <= start.value) later.value = "1";
	}
	update();
	return {
		element: h("div", { class: "stack times" }, labelled("When", mode), fields),
		get: () => (mode.value === "always" ? null : { days: days.get(), start: start.value, end: end.value, later: Number(later.value), timezone: timezone.value, channelId: channel.value }),
	};
}

/** A role from a list, or a person to search for. `value` is what goes to the bot. */
function subjectPicker(row) {
	const value = { subjectId: row?.subjectId ?? "", isRole: row?.isRole ?? true };
	const area = h("div", { class: "stack" });
	const roleSelect = h("select", { "aria-label": "Role", onchange: event => { value.subjectId = event.target.value; } },
		h("option", { value: "" }, "Choose a role"), access.roles.map(([id, name]) => h("option", { value: id, selected: id === value.subjectId }, name)));
	const results = h("div", { class: "results", "aria-live": "polite" });
	const chosen = name => results.replaceChildren(h("span", {}, "Chosen: ", h("b", {}, name)));
	const input = h("input", {
		type: "search", "aria-label": "Find a person", placeholder: "Start of their name",
		oninput: event => findPeople(event.target.value, found => {
			value.subjectId = "";
			if (!found) results.replaceChildren();
			else if (typeof found === "string") results.replaceChildren(found);
			else if (!found.length) results.replaceChildren("Nobody's name starts with that.");
			else results.replaceChildren(...found.slice(0, 6).map(({ user, name, tag }) => button(`${name} (@${tag})`, () => { value.subjectId = user; input.value = name; chosen(name); })));
		}),
	});
	if (row && !row.isRole) chosen(row.who ?? row.name);
	const show = isRole => {
		if (value.isRole !== isRole) value.subjectId = isRole ? roleSelect.value : "";
		value.isRole = isRole;
		area.replaceChildren(...(isRole ? [roleSelect] : [input, results]));
	};
	const kind = h("select", { "aria-label": "Role or person", onchange: event => show(event.target.value === "role") },
		h("option", { value: "role", selected: value.isRole }, "A role"), h("option", { value: "person", selected: !value.isRole }, "One person"));
	show(value.isRole);
	return { value, element: h("div", { class: "stack" }, h("span", {}, "Who"), kind, area) };
}

function queuePicker() {
	const chosen = new Set(accessQueue ? [accessQueue] : []);
	const boxes = state.queues.map(queue => h("input", {
		type: "checkbox", value: queue.id, checked: chosen.has(queue.id),
		onchange: event => { if (event.target.checked) chosen.add(queue.id); else chosen.delete(queue.id); },
	}));
	const all = button("Choose all", () => boxes.forEach(box => { box.checked = true; chosen.add(box.value); }), { class: "small-button" });
	return {
		get: () => [...chosen],
		element: h("fieldset", {}, h("legend", {}, "Queues"), h("div", { class: "checks" }, boxes.map((box, index) => h("label", {}, box, state.queues[index].name))), state.queues.length > 1 && all),
	};
}

const orderInput = value => h("input", { type: "number", min: 0, max: 1000, value: value ?? 5 });
const reasonInput = value => h("input", { type: "text", maxlength: 300, value: value ?? "" });
const labelled = (label, input, hint) => h("label", { class: "stack" }, h("span", {}, label), input, hint && h("span", { class: "muted small" }, hint));

/** Adds to one of the lists, or changes someone's priority. */
function openAccess(kind, row) {
	const isPriority = kind === "Priority";
	const subject = subjectPicker(row);
	const queues = !row && kind !== "Admin" && queuePicker();
	const order = isPriority && orderInput(row?.order);
	const reason = kind !== "Admin" && reasonInput(row?.reason);
	const times = isPriority && timesPicker(row?.times);
	// The same role often has the same times in several queues
	const describe = other => JSON.stringify([other.subjectId, other.isRole, other.times, other.order, other.reason]);
	const others = row?.times ? access.times.filter(other => other.id !== row.id && describe(other) === describe(row)) : [];
	const alsoOthers = h("input", { type: "checkbox" });
	openDialog({
		title: row ? `Priority of ${row.name}` : { Priority: "Give priority", Blacklist: "Block from a queue", Whitelist: "Add to the whitelist", Admin: "Add a bot admin" }[kind],
		submitLabel: row ? "Save" : kind === "Blacklist" ? "Block" : "Add",
		content: h("div", { class: "scroll" },
			kind === "Blacklist" && h("p", {}, "They're removed straight away if they're waiting in these queues."),
			kind === "Whitelist" && h("p", {}, "Once a queue has a whitelist, nobody else can join it. People already waiting stay."),
			kind === "Admin" && h("p", {}, "They can use every admin command and this website."),
			subject.element,
			queues?.element,
			others.length > 0 && h("div", { class: "checks" }, h("label", {}, alsoOthers,
				`Also change it in ${others.map(other => state.queues.find(queue => queue.id === other.queueId)?.name).join(", ")}, where it's the same`)),
			times?.element,
			order && labelled("Order", order, "Lower numbers go first"),
			reason && labelled("Reason (optional)", reason)
		),
		onsubmit: showError => act({
			type: `${row ? "save" : "add"}${kind}`,
			...(row?.times ? { windowIds: [row, ...(alsoOthers.checked ? others : [])].map(({ id }) => id) } : { id: row?.id }),
			...subject.value,
			queueIds: queues ? queues.get() : undefined,
			times: times ? times.get() : undefined,
			order: order ? order.value : undefined,
			reason: reason ? reason.value : undefined,
		}, showError),
	});
}

function openSchedule(row) {
	const simple = row ? readCron(row.cron) : { time: "18:00", days: [] };
	const subject = subjectPicker(row?.subjectId ? row : null);
	const queues = !row && queuePicker();
	const order = orderInput(row?.order);
	const reason = reasonInput(row?.reason);
	const orderRow = labelled("Order", order, "Lower numbers go first");
	const command = h("select", { onchange: () => update() }, access.commands.map(([value, label]) => h("option", { value, selected: value === row?.command }, label)));

	const time = h("input", { type: "time", value: simple?.time ?? "18:00" });
	const days = dayPicker(simple?.days ?? []);
	const custom = h("input", { type: "text", maxlength: 100, value: row?.cron ?? "", placeholder: "0 18 * * 5" });
	const timeRow = labelled("Time", time);
	const customRow = labelled("Custom schedule", custom, "Five parts: minute, hour, day, month, weekday");
	const mode = h("select", { onchange: () => update() },
		h("option", { value: "simple", selected: Boolean(simple) }, "On days of the week"), h("option", { value: "custom", selected: !simple }, "Custom (cron)"));

	const timezone = timezoneSelect(row?.timezone);
	const channel = channelSelect(row?.channelId);

	function update() {
		subject.element.hidden = !command.value.startsWith("prioritize");
		orderRow.hidden = command.value !== "prioritize_add";
		days.element.hidden = timeRow.hidden = mode.value !== "simple";
		customRow.hidden = mode.value === "simple";
	}
	update();

	function getCron() {
		if (mode.value !== "simple") return custom.value;
		const chosen = days.get();
		const [hour, minute] = time.value.split(":").map(Number);
		return chosen.length && time.value ? `${minute} ${hour} * * ${chosen.length === 7 ? "*" : chosen.join(",")}` : "";
	}

	openDialog({
		title: row ? "Change schedule" : "New schedule",
		submitLabel: row ? "Save" : "Add",
		content: h("div", { class: "scroll" },
			labelled("What should happen", command),
			subject.element,
			orderRow,
			queues?.element,
			labelled("When", mode),
			days.element, timeRow, customRow,
			labelled("Timezone", timezone),
			labelled("Post a message in", channel, "Not every action has a message"),
			labelled("Reason (optional)", reason)
		),
		onsubmit: showError => act({
			type: row ? "saveSchedule" : "addSchedule",
			id: row?.id,
			queueIds: queues ? queues.get() : undefined,
			command: command.value,
			...subject.value,
			order: order.value,
			cron: getCron(),
			timezone: timezone.value,
			channelId: channel.value,
			reason: reason.value,
		}, showError),
	});
}

// ====================================================================
//                             Blacklist
// ====================================================================

const dayOf = time => new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

/** Text with its links clickable. Only real web addresses become links. */
function withLinks(text) {
	return text.split(/(https?:\/\/[^\s<>"]+)/).map((part, index) => (index % 2
		? h("a", { class: "plain", href: part, target: "_blank", rel: "noopener noreferrer" }, part)
		: part));
}

function blacklistPage() {
	if (!blacklist) return h("main", {}, h("h1", {}, "Blacklist"), h("p", { class: "muted" }, "Loading..."));
	const { canReview, canSetUp, isSetUp, reports, declined, matches: same, entries } = blacklist;
	const text = search.trim().toLowerCase();
	const found = entries.filter(entry => (!category || entry.categories.includes(category)) && (!text || [entry.ign, entry.guild, entry.reason, ...categoryNames(entry.categories), ...entry.history.flatMap(report => [report.reason, report.guild]), ...entry.accounts.map(({ name }) => name)].some(value => value?.toLowerCase().includes(text))));
	const isFiltered = text || category;
	const details = row => [
		row.guild && h("p", { class: "small" }, `Guild: ${row.guild}`),
		row.categories && h("p", { class: "categories", "aria-label": "Categories" }, row.categories.length ? categoryNames(row.categories).map(name => h("span", {}, name)) : h("span", {}, "No category yet")),
		h("p", { class: "reason" }, withLinks(row.reason)),
		row.link && h("p", { class: "small" }, h("a", { class: "plain", href: row.link, target: "_blank", rel: "noopener noreferrer" }, "Open the report in Discord"), ", with any screenshots"),
	];

	const STATUS = { waiting: "Waiting", approved: "Approved", declined: "Declined" };
	const otherReports = others => h("details", { open: openOthers.has(others[0].id), ontoggle: event => openOthers[event.target.open ? "add" : "delete"](others[0].id) },
		h("summary", {}, plural(others.length, "other report", "other reports")),
		h("ul", { class: "history" }, others.map(other => h("li", {},
			h("p", { class: "small" }, h("b", {}, STATUS[other.status]), `${other.by ? ` by ${other.by}` : ""}, ${dayOf(other.time)}${other.note ? `: ${other.note}` : ""}`),
			details({ ...other, categories: other.categories.length ? other.categories : null }),
			h("p", { class: "muted small" }, `Reported by ${other.reporter}`)))));
	const history = entry => h("div", {}, h("h4", {}, `Also reported for (${entry.history.length})`), h("ul", { class: "history" }, entry.history.map(report => h("li", {},
		details({ ...report, guild: report.guild !== entry.guild && report.guild }),
		h("p", { class: "muted small" }, `Reported by ${report.reporter}, approved by ${report.by}, ${dayOf(report.time)}`),
		canReview && button("Remove this report", () => act({ type: "removePlayerReport", id: report.id }), { class: "small-button", "aria-label": `Remove this report from ${entry.ign}`, "data-key": `remove-report-${report.id}` })))));

	return h("main", {},
		h("div", { class: "top" },
			h("div", {}, h("h1", {}, "Blacklist"), h("p", { class: "muted" }, "These players can't use any queue.")),
			h("input", {
				type: "search", "aria-label": "Search the blacklist", placeholder: "Name, guild or reason", value: search, "data-key": "search",
				oninput: event => { search = event.target.value; render(); },
			}),
			h("select", { "aria-label": "Category", "data-key": "category", onchange: event => { category = event.target.value; render(); } },
				[["", "All categories"], ...blacklist.categories].map(([value, label]) => h("option", { value, selected: value === category }, label))),
			canReview && button("Add a player", () => openPlayer(), { class: "outline", "data-key": "add-player" }),
			canSetUp && button("Settings", openBlacklistSettings, { class: "outline", "aria-label": "Blacklist settings", "data-key": "blacklist-settings" })
		),
		!canReview && h("p", { class: "notice" }, "You can see the blacklist, but only people with the role for reviewing reports can change it."),
		!isSetUp && h("p", { class: "notice" }, "Members can't report players yet. ", canSetUp ? "Press Settings to choose who reviews reports and where they're sent." : "A server administrator has to choose who reviews reports."),
		reports.length > 0 && h("section", { class: "waiting", "aria-label": "Reports" }, h("h2", {}, `${plural(reports.length, "report", "reports")} to review`),
			h("div", { class: "cards" }, reports.map(report => h("article", { class: "card" },
				h("h3", {}, report.ign),
				h("p", { class: "muted small" }, `Reported by ${report.reporter}, ${dateTime(report.time)}${report.discord ? `. Their Discord: ${report.discord}` : ""}`),
				report.listed && h("p", { class: "listed" }, `Already on the blacklist for ${categoryNames(report.listed).join(", ") || "no category yet"}. Approving adds this to their history.`),
				details(report),
				report.others.length > 0 && otherReports(report.others),
				canReview && h("div", { class: "row-buttons" },
					button("Approve", () => openApprove(report), { class: "primary", "aria-label": `Approve the report about ${report.ign}`, "data-key": `approve-${report.id}` }),
					button("Decline", () => openDecline(report), { "aria-label": `Decline the report about ${report.ign}`, "data-key": `decline-${report.id}` }))
			)))),
		same.length > 0 && h("section", { class: "waiting", "aria-label": "Same name" }, h("h2", {}, "Is this the same person?"),
			h("p", { class: "muted" }, "They have the same name as someone on the blacklist. They can't join a queue until this is answered, but keep a spot they already have."),
			h("div", { class: "cards" }, same.map(match => h("article", { class: "card" },
				h("h3", {}, `${match.name} could be ${match.ign}`),
				h("p", { class: "muted small" }, match.tag && `@${match.tag}`),
				h("p", { class: "reason" }, withLinks(match.reason)),
				canReview && h("div", { class: "row-buttons" },
					button("Yes, keep them out", () => act({ type: "answerMatch", id: match.id, isSame: true }), { class: "danger", "data-key": `same-${match.id}` }),
					button("No, let them in", () => act({ type: "answerMatch", id: match.id, isSame: false }), { "data-key": `different-${match.id}` }))
			)))),
		h("h2", {}, isFiltered ? `${found.length} of ${plural(entries.length, "player", "players")}` : plural(entries.length, "player", "players")),
		found.length
			? h("ul", { class: "log players" }, found.map(entry => h("li", {},
				h("div", { class: "player" },
					h("h3", {}, entry.ign),
					details(entry),
					entry.accounts.length > 0 && h("p", { class: "small" }, `Discord: ${entry.accounts.map(({ name }) => name).join(", ")}`),
					h("p", { class: "muted small" }, `${entry.reporter ? `Reported by ${entry.reporter}, approved` : "Added"} by ${entry.by}, ${dayOf(entry.time)}`),
					entry.history.length > 0 && history(entry)),
				canReview && h("div", { class: "row-buttons" },
					button("Edit", () => openPlayer(entry), { "aria-label": `Edit ${entry.ign}`, "data-key": `edit-player-${entry.id}` }),
					button("Remove", () => openRemovePlayer(entry), { "aria-label": `Remove ${entry.ign}`, "data-key": `remove-player-${entry.id}` }))
			)))
			: h("p", { class: "none" }, isFiltered ? "Nobody on the blacklist matches." : "Nobody is on the blacklist."),
		declined.length > 0 && h("details", { class: "declined", open: showDeclined, ontoggle: event => { showDeclined = event.target.open; } },
			h("summary", { "data-key": "declined" }, `Declined reports (${declined.length})`),
			h("p", { class: "muted small" }, "These are deleted after 90 days."),
			h("ul", { class: "log players" }, declined.map(report => h("li", {}, h("div", { class: "player" },
				h("h3", {}, report.ign),
				details(report),
				h("p", { class: "muted small" }, `Reported by ${report.reporter}, declined by ${report.by}${report.note ? `: ${report.note}` : ""}`))))))
	);
}

const categoryNames = chosen => blacklist.categories.filter(([value]) => chosen.includes(value)).map(([, label]) => label);

function categoryPicker(chosen = []) {
	const boxes = blacklist.categories.map(([value]) => h("input", { type: "checkbox", value, checked: chosen.includes(value) }));
	return {
		get: () => boxes.filter(box => box.checked).map(box => box.value),
		element: h("fieldset", {}, h("legend", {}, "Categories, choose everything that fits"),
			h("div", { class: "checks two-columns" }, boxes.map((box, index) => h("label", {}, box, blacklist.categories[index][1])))),
	};
}

function openApprove(report) {
	const categories = categoryPicker();
	openDialog({
		title: report.listed ? `Another report about ${report.ign}` : `Add ${report.ign} to the blacklist`,
		submitLabel: "Approve",
		content: categories.element,
		onsubmit: showError => act({ type: "approveReport", id: report.id, categories: categories.get() }, showError),
	});
}

function openDecline(report) {
	const note = h("input", { type: "text", maxlength: 300 });
	openDialog({
		title: `Decline the report about ${report.ign}`,
		submitLabel: "Decline",
		content: labelled("Why? (optional)", note, `${report.reporter} will see this`),
		onsubmit: showError => act({ type: "declineReport", id: report.id, note: note.value }, showError),
	});
}

function openRemovePlayer(entry) {
	openDialog({
		title: `Take ${entry.ign} off the blacklist?`,
		submitLabel: "Remove",
		content: h("p", {}, "They'll be able to use the queues again."),
		onsubmit: showError => act({ type: "removePlayer", id: entry.id }, showError),
	});
}

/** Adds a player, or changes one. */
function openPlayer(entry) {
	const ign = h("input", { type: "text", maxlength: 20, value: entry?.ign ?? "", autofocus: !entry });
	const reason = h("textarea", { maxlength: 1500, rows: 4, value: entry?.reason ?? "" });
	const guild = h("input", { type: "text", maxlength: 30, value: entry?.guild ?? "" });
	const categories = categoryPicker(entry?.categories);
	let userId = "";
	const results = h("div", { class: "results", "aria-live": "polite" });
	const person = h("input", {
		type: "search", placeholder: "Start of their name",
		oninput: event => findPeople(event.target.value, people => {
			userId = "";
			if (!Array.isArray(people) || !people.length) {
				results.replaceChildren(people ? "Nobody's name starts with that." : "");
				if (typeof people === "string") results.replaceChildren(people);
				return;
			}
			results.replaceChildren(...people.slice(0, 6).map(({ user, name, tag }) => button(`${name} (@${tag})`, () => {
				userId = user;
				person.value = name;
				results.replaceChildren(h("span", {}, "Chosen: ", h("b", {}, name)));
			})));
		}),
	});
	const showError = message => { dialog.querySelector(".error").textContent = message; };
	openDialog({
		title: entry ? `Edit ${entry.ign}` : "Add a player",
		submitLabel: entry ? "Save" : "Add",
		content: h("div", { class: "scroll" },
			labelled("Name in the game", ign, "One character, spelled exactly like in the game"),
			labelled("Guild (optional)", guild),
			categories.element,
			labelled("What happened?", reason, "With links to any proof"),
			entry?.accounts.length > 0 && h("div", { class: "stack" }, h("span", {}, "Their Discord accounts"), entry.accounts.map(account => h("div", { class: "account-row" },
				h("span", {}, account.name),
				button("Remove", () => act({ type: "removePlayerAccount", id: account.id }, showError), { "aria-label": `Remove the account ${account.name}` })))),
			labelled(entry?.accounts.length ? "Add another Discord account" : "Their Discord account (optional)", person, "They're taken out of the queues straight away"),
			results
		),
		onsubmit: showProblem => {
			// Otherwise it looks like they were added when nobody was chosen
			if (person.value.trim() && !userId) return showProblem("Choose the person from the list, or clear that box.");
			return act({ type: entry ? "savePlayer" : "addPlayer", id: entry?.id, ign: ign.value, guild: guild.value, categories: categories.get(), reason: reason.value, userId }, showProblem);
		},
	});
}

function openBlacklistSettings() {
	const again = blacklist.settings.blacklistFormChannelId && h("div", { class: "field" },
		h("span", {}, "Post the report button again", h("small", {}, "If its message was deleted, or other messages have pushed it up")),
		button("Post again", () => act({ type: "postReportForm" }, message => { dialog.querySelector(".error").textContent = message; })));
	openSettingsDialog({ title: "Blacklist settings", groups: blacklist.fields, original: blacklist.settings, action: { type: "saveBlacklistSettings" }, extra: again });
}

// ====================================================================
//                             Statistics
// ====================================================================

const percent = (part, whole) => (whole ? `${Math.round(part / whole * 100)}%` : "0%");

function chooseGridQueue(id) {
	gridQueue = id;
	render();
	refresh();
}

function statisticsPage() {
	const period = number => button(`${number} days`, () => { days = number; render(); refresh(); }, { "aria-pressed": String(days === number), "data-key": `days-${number}` });
	const top = h("div", { class: "top" },
		h("div", {}, h("h1", {}, "Statistics"), h("p", { class: "muted" }, statistics?.since ? `Counted since ${new Date(statistics.since).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}` : "How the queues are doing")),
		h("div", { class: "tabs", role: "group", "aria-label": "Period" }, [7, 30, 90].map(period)));
	if (!statistics) return h("main", {}, top, h("p", { class: "muted" }, "Loading..."));
	if (!statistics.since) return h("main", {}, top, h("p", { class: "nothing-yet" }, "Nothing has been counted yet. This fills in as people join queues and get called."), mostMissed());

	const sum = key => statistics.queues.reduce((total, queue) => total + queue[key], 0);
	const calls = queue => queue.accepted + queue.declined + queue.missed;
	const total = { accepted: sum("accepted"), declined: sum("declined"), missed: sum("missed"), waited: sum("waited") };
	const wait = row => (row.accepted ? duration(Math.round(row.waited / row.accepted)) : "None yet");
	return h("main", {},
		top,
		h("div", { class: "tiles" },
			tile("Joined a queue", sum("joined"), "times"),
			tile("Went to a party", total.accepted, `of ${plural(calls(total), "call", "calls")} answered or missed`),
			tile("Average wait", wait(total), "from joining to On my way"),
			tile("Missed calls", total.missed, `${percent(total.missed, calls(total))} of calls`)
		),
		h("section", { class: "card wide-card" }, h("h2", {}, "By queue"),
			h("div", { class: "scroll-x", tabindex: 0, role: "region", "aria-label": "By queue" }, h("table", { class: "numbers" },
				h("thead", {}, h("tr", {}, ["Queue", "Joined", "Went to a party", "Average wait", "Couldn't make it", "Missed calls"].map(name => h("th", { scope: "col" }, name)))),
				h("tbody", {}, [...statistics.queues].sort((a, b) => b.joined - a.joined).map(queue => h("tr", {},
					h("th", { scope: "row" }, queue.name),
					h("td", {}, String(queue.joined)), h("td", {}, String(queue.accepted)), h("td", {}, wait(queue)), h("td", {}, String(queue.declined)),
					h("td", {}, queue.missed ? `${queue.missed} (${percent(queue.missed, calls(queue))})` : "0")
				)))
			))),
		h("div", { class: "top grid-top" }, h("h2", {}, "By hour"), h("a", { href: "/times" }, "Open the page for members")),
		queueFilter(state.queues, gridQueue, chooseGridQueue),
		busyTimes(statistics),
		waitTimes(statistics),
		mostMissed()
	);
}

/** The same lists as /afk statistics. They don't change with the period at the top. */
function mostMissed() {
	const { missedCalls, missedChecks } = statistics;
	const list = (title, hint, people, empty, describe) => h("section", { class: "card" },
		h("h2", {}, title),
		h("p", { class: "muted small" }, hint),
		people.length
			? h("ol", { class: "ranking" }, people.map((row, index) => h("li", {}, h("span", { class: "muted" }, `${index + 1}`), personLink(row), h("span", {}, describe(row)))))
			: h("p", { class: "none" }, empty));
	return h("div", { class: "cards" },
		list("Who misses the most calls", "Of all time", missedCalls.people, "Nobody has missed a call.",
			row => `${row.total} in total, ${row.recent} in ${missedCalls.days} days`),
		list("Who misses the most activity checks", `Last ${missedChecks.days} days`, missedChecks.people, "Nobody has missed an activity check.", row => String(row.total)));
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
	if (!away) return h("main", {}, h("h1", {}, "Absences"), h("p", { class: "muted" }, "Loading..."));
	month ??= away.today.slice(0, 7);
	day ??= away.today;
	const entries = away.entries.filter(matches);
	const awayToday = away.entries.filter(entry => isAway(entry, away.today)).length;

	const weeks = [];
	const first = `${month}-01`;
	for (let start = addDays(first, -weekday(first)); start < first || start.startsWith(month); start = addDays(start, 7)) weeks.push(start);

	return h("main", {},
		h("div", { class: "top" },
			h("div", {}, h("h1", {}, "Absences"), h("p", { class: "muted small" }, `${plural(awayToday, "person", "people")} away today `,
				h("span", { class: "legend" }, h("i"), "Unavailable ", h("i", { class: "limited" }), "Limited"))),
			h("div", { class: "month" },
				h("h2", { "aria-live": "polite" }, formatDate(first, { month: "long", year: "numeric" })),
				button("Previous", () => changeMonth(-1), { "aria-label": "Previous month", "data-key": "previous-month" }),
				button("Today", () => { month = away.today.slice(0, 7); day = away.today; render(); }, { "data-key": "today" }),
				button("Next", () => changeMonth(1), { "aria-label": "Next month", "data-key": "next-month" })
			),
			searchBox(),
			button("Settings", openAwaySettings, { class: "outline", "aria-label": "Absence settings", "data-key": "away-settings" })
		),
		!away.entries.length && h("p", { class: "empty" }, "Nobody has added an absence yet. People add them with /away add in Discord, or with the form. Press Settings to post it."),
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
			h("div", {}, personLink(entry), h("span", { class: `bar${entry.limited ? " limited" : ""}` }, entry.limited ? "Limited" : "Unavailable")),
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
	if (queue) openSettingsDialog({ title: `${queue.name} settings`, groups: state.queueFields, original: queue.settings, action: { type: "saveQueue", queueId: queue.id }, queue });
	else openSettingsDialog({ title: "Bot settings", groups: state.botFields, original: state.botSettings, action: { type: "saveBot" } });
}

function openAwaySettings() {
	const again = away.settings.awayChannelId && h("div", { class: "field" },
		h("span", {}, "Post the form again", h("small", {}, "If its message was deleted, or other messages have pushed it up")),
		button("Post again", () => act({ type: "postAwayForm" }, message => { dialog.querySelector(".error").textContent = message; })));
	openSettingsDialog({ title: "Absence settings", groups: away.fields, original: away.settings, action: { type: "saveAway" }, extra: again });
}

function openSettingsDialog({ title, groups, original, action, queue, extra }) {
	const draft = { ...original };
	const tabs = h("div", { class: "tabs", role: "group", "aria-label": "Setting groups" });
	const fields = h("div", { class: groups.length > 1 ? "fields" : "fields short" });
	let sure = false;

	function show(name) {
		sure = false;
		tabs.replaceChildren(...groups.map(group => button(group.name, () => {
			show(group.name);
			tabs.querySelector('[aria-pressed="true"]').focus();
		}, { "aria-pressed": String(group.name === name) })));
		fields.replaceChildren(...groups.find(group => group.name === name).fields.map(field => fieldRow(field, draft)));
		if (extra) fields.append(extra);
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
		title,
		wide: true,
		submitLabel: "Save",
		content: groups.length > 1 ? [tabs, fields] : [fields],
		onsubmit: showError => {
			// Only what was changed, so this can't overwrite someone else's changes
			const values = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== original[key]));
			return act({ ...action, values }, (message, group) => {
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
