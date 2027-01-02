import { button, h, plural } from "/shared.js";

// The blacklist, for the admin site and the page for members. The one for members gets no `actions`, and the bot doesn't send it
// any names of people in the server.

const dayOf = time => new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const STATUS = { waiting: "Waiting", approved: "Approved", declined: "Declined" };

/** Text with its links clickable. Only real web addresses become links. */
function withLinks(text) {
	return text.split(/(https?:\/\/[^\s<>"]+)/).map((part, index) => (index % 2
		? h("a", { class: "plain", href: part, target: "_blank", rel: "noopener noreferrer" }, part)
		: part));
}

/** The player that a link from Discord is about, like /#player-12. Remembered for this tab, because logging in leaves the page. */
export function getLinkedPlayer() {
	const linked = location.hash.match(/^#(player-\d+)$/)?.[1];
	try {
		if (linked) sessionStorage.setItem("player", linked);
		return linked ?? sessionStorage.getItem("player");
	}
	catch {
		return linked;
	}
}

function forgetLinkedPlayer() {
	history.replaceState(null, "", location.pathname);
	try {
		sessionStorage.removeItem("player");
	}
	catch {
		// it wasn't saved either
	}
}

/** Keeps track of what's open. `redraw` draws the whole page again. */
export function createBlacklistView(redraw) {
	let tab = null;
	let search = "";
	let category = "";
	let isGone = false; // the link was about someone who isn't on the blacklist any more
	let chosen = null; // what they clicked. Otherwise the first one is shown, except on a phone.

	function choose(key) {
		isGone = false;
		chosen = key;
		redraw();
		document.querySelector(".bl-detail")?.scrollTo(0, 0);
		if (window.matchMedia("(max-width: 800px)").matches) window.scrollTo(0, 0);
	}

	return function draw(data, actions) {
		const names = values => data.categories.filter(([value]) => values.includes(value)).map(([, label]) => label);
		const text = search.trim().toLowerCase();
		const matches = values => !text || values.some(value => value?.toLowerCase().includes(text));

		const players = data.entries.map(entry => ({
			key: `player-${entry.id}`,
			title: entry.ign,
			side: entry.guild,
			line: names(entry.categories).join(", ") || "No category yet",
			note: entry.history.length ? plural(entry.history.length + 1, "report", "reports") : "",
			isFound: (!category || entry.categories.includes(category))
				&& matches([entry.ign, entry.guild, entry.reason, ...names(entry.categories), ...entry.history.flatMap(report => [report.reason, report.guild]), ...(entry.accounts ?? []).map(({ name }) => name)]),
			detail: () => playerDetail(entry, names, actions),
		}));
		const reviews = actions ? [
			...data.matches.map(match => ({
				key: `match-${match.id}`,
				title: match.ign,
				side: match.isApplying ? "Applying to join" : "Same name",
				line: `Is ${match.name} the same person?`,
				isFound: matches([match.ign, match.name, match.answer, match.reason]),
				detail: () => matchDetail(match, actions),
			})),
			...data.reports.map(report => ({
				key: `report-${report.id}`,
				title: report.ign,
				side: dayOf(report.time),
				line: report.reason.replace(/\s+/g, " "),
				note: report.listed ? "Already listed" : "",
				isFound: matches([report.ign, report.guild, report.reason, report.reporter]),
				detail: () => reportDetail(report, names, actions),
			})),
		] : [];
		const declined = actions ? data.declined.map(report => ({
			key: `declined-${report.id}`,
			title: report.ign,
			side: dayOf(report.time),
			line: report.reason.replace(/\s+/g, " "),
			isFound: matches([report.ign, report.guild, report.reason, report.reporter]),
			detail: () => reportDetail(report, names, actions, true),
		})) : [];

		const removed = actions ? data.removed.map(player => ({
			key: `removed-${player.id}`,
			title: player.ign,
			side: dayOf(player.time),
			line: names(player.categories).join(", "),
			isFound: matches([player.ign, player.reason, ...player.discord, ...names(player.categories)]),
			detail: () => removedDetail(player, names, actions),
		})) : [];

		const linked = getLinkedPlayer();
		if (linked) {
			forgetLinkedPlayer();
			tab = "players";
			chosen = linked;
			isGone = !players.some(({ key }) => key === linked);
		}
		// Only chosen once, so the page doesn't change by itself when a report comes in
		tab ??= reviews.length && actions.canReview ? "reviews" : "players";
		const tabs = { reviews: ["To review", reviews, "Nothing to review."], players: ["Players", players, "Nobody is on the blacklist."], declined: ["Declined", declined, "No declined reports in the last 90 days."], removed: ["Taken off", removed, "Nobody has been taken off the blacklist."] };
		const [, all, empty] = tabs[tab];
		const rows = all.filter(row => row.isFound);
		const picked = rows.find(({ key }) => key === chosen);
		const shown = picked ?? rows[0];

		return [
			isGone && h("p", { class: "notice" }, "The player from that link isn't on the blacklist any more."),
			h("div", { class: "bl-bar" },
				actions && h("div", { class: "tabs", role: "group", "aria-label": "Show" }, Object.entries(tabs).map(([key, [label, list]]) => button(`${label} (${list.length})`, () => {
					tab = key;
					choose(null);
				}, { "aria-pressed": String(tab === key), "data-key": `bl-tab-${key}` }))),
				h("input", {
					type: "search", "aria-label": "Search the blacklist", placeholder: "Name, guild or reason", value: search, "data-key": "bl-search",
					oninput: event => { search = event.target.value; redraw(); },
				}),
				tab === "declined" && actions.canReview && declined.length > 0 && button("Delete all declined", () => actions.deleteDeclined(), { class: "outline", "data-key": "bl-delete-all" }),
				tab === "players" && h("select", { "aria-label": "Category", "data-key": "bl-category", onchange: event => { category = event.target.value; redraw(); } },
					[["", "All categories"], ...data.categories].map(([value, label]) => h("option", { value, selected: value === category }, label)))
			),
			shown
				? h("div", { class: `bl${picked ? " picked" : ""}` },
					h("ul", { class: "bl-list scroll-y", "aria-label": tabs[tab][0] }, rows.map(row => h("li", {}, h("button", {
						type: "button", onclick: () => choose(row.key), "aria-pressed": String(row === shown), "data-key": row.key,
					},
					h("span", { class: "bl-line" }, h("b", {}, row.title), h("span", {}, row.side)),
					h("span", { class: "bl-line" }, h("span", {}, row.line), row.note && h("span", { class: "bl-note" }, row.note)))))),
					h("section", { class: "bl-detail scroll-y", "aria-label": shown.title },
						button("Back to the list", () => choose(null), { class: "outline bl-back", "data-key": "bl-back" }),
						shown.detail()))
				: h("p", { class: "bl-empty" }, all.length ? "Nothing matches." : empty),
		];
	};
}

/** Every page on the right starts the same way: a name, buttons, and a short list of facts. */
function detail(title, buttons, facts, ...rest) {
	return [
		h("div", { class: "bl-head" }, h("h2", {}, title), buttons && h("div", { class: "row-buttons" }, buttons)),
		h("dl", { class: "bl-facts" }, facts.filter(([, value]) => value).map(([name, value]) => [h("dt", {}, name), h("dd", {}, value)])),
		...rest,
	];
}

const chips = names => h("span", { class: "categories" }, names.map(name => h("span", {}, name)));

const discordLink = report => report.link && h("a", { class: "plain", href: report.link, target: "_blank", rel: "noopener noreferrer" }, "Open in Discord");

/** One thing a player did. They all look the same, also the one they were first added for. */
function reportItem(report, heading, remove) {
	const facts = [
		report.guild && `Guild: ${report.guild}`,
		report.reporter && `Reported by ${report.reporter}`,
		report.witnesses?.length > 0 && `Seen by ${report.witnesses.join(", ")}`,
	].filter(Boolean).join(". ");
	return h("li", {},
		h("p", { class: "bl-line" }, h("b", {}, dayOf(report.time)), h("span", {}, heading)),
		h("p", { class: "reason" }, withLinks(report.reason)),
		facts && h("p", { class: "muted small" }, facts),
		(report.link || remove) && h("p", { class: "bl-links small" }, discordLink(report), remove));
}

function playerDetail(entry, names, actions) {
	const first = { ...entry, guild: null, categories: entry.firstCategories };
	const reports = [...entry.history].reverse();
	const heading = report => (reports.length ? names(report.categories).join(", ") : "");
	return detail(
		entry.ign,
		actions?.canReview && [
			button("Edit", () => actions.edit(entry), { "data-key": "bl-edit" }),
			button("Remove", () => actions.remove(entry), { "data-key": "bl-remove" }),
		],
		[
			["Guild", entry.guild ?? "Not known"],
			["Categories", entry.categories.length ? chips(names(entry.categories)) : "None yet"],
			["Discord", entry.accounts?.map(({ name }) => name).join(", ")],
			["Not them", entry.others?.length > 0 && h("span", { class: "bl-others" }, entry.others.map(({ id, name }) => h("span", {}, name, " ",
				actions.canReview && button("Undo", () => actions.undo(id), { class: "link", "aria-label": `Undo: ${name} isn't ${entry.ign}`, "data-key": `undo-${id}` }))))],
			[entry.reporter ? "Approved by" : "Added by", entry.by],
		],
		h("h3", {}, reports.length ? `What they did (${reports.length + 1})` : "What they did"),
		h("ul", { class: "bl-reports" },
			reports.map(report => reportItem({ ...report, guild: report.guild !== entry.guild && report.guild }, heading(report), actions?.canReview && button("Remove this report", () => actions.removeReport(report), { class: "link", "data-key": `remove-report-${report.id}` }))),
			reportItem(first, heading(first)))
	);
}

function reportDetail(report, names, actions, isDeclined) {
	return detail(
		report.ign,
		actions.canReview && (isDeclined ? [button("Delete", () => actions.deleteDeclined(report), { "data-key": "bl-delete" })] : [
			button("Approve", () => actions.approve(report), { class: "primary", "data-key": "bl-approve" }),
			button("Decline", () => actions.decline(report), { "data-key": "bl-decline" }),
		]),
		[
			["Guild", report.guild ?? "Not given"],
			["Reported by", `${report.reporter}, ${dayOf(report.time)}`],
			["Seen by", report.witnesses.join(", ")],
			["Discord", report.discord],
			["Could be", report.applicants?.length > 0 && `${report.applicants.join(", ")}, who gave this name when they applied to join`],
			["Declined by", isDeclined && `${report.by}${report.note ? `: ${report.note}` : ""}`],
		],
		report.listed && h("p", { class: "bl-listed" }, `Already on the blacklist for ${names(report.listed).join(", ") || "no category yet"}. Approving adds this to what they did.`),
		h("h3", {}, "What happened"),
		h("p", { class: "reason" }, withLinks(report.reason)),
		report.link && h("p", { class: "small" }, discordLink(report), ", with any screenshots"),
		report.others?.length > 0 && [
			h("h3", {}, `Other reports about them (${report.others.length})`),
			h("ul", { class: "bl-reports" }, report.others.map(other => reportItem(other, [STATUS[other.status], names(other.categories).join(", "), other.note].filter(Boolean).join(": ")))),
		]
	);
}

/** They can use the queues, but are remembered in case they apply to join again. */
function removedDetail(player, names, actions) {
	return detail(
		player.ign,
		actions.canReview && [button("Forget", () => actions.forget(player), { "data-key": "bl-forget" })],
		[
			["Categories", chips(names(player.categories))],
			["Discord", player.discord.join(", ")],
			["Taken off by", `${player.by}, ${dayOf(player.time)}`],
		],
		h("p", {}, "They can use the queues. If they apply to join the server again, I'll mention it in the review channel."),
		h("h3", {}, "Why they were on the blacklist"),
		h("p", { class: "reason" }, withLinks(player.reason))
	);
}

function matchDetail(match, actions) {
	return detail(
		`Is this ${match.ign}?`,
		actions.canReview && [
			button("Yes, keep them out", () => actions.answer(match, true), { class: "danger", "data-key": "bl-same" }),
			button("No, let them in", () => actions.answer(match, false), { "data-key": "bl-different" }),
		],
		[[match.isApplying ? "Applying to join" : "In this server", `${match.name}${match.tag ? ` (@${match.tag})` : ""}`], ["Their application", match.answer], ["On the blacklist", match.ign]],
		h("p", {}, match.isApplying
			? "Their application to join the server is still waiting. Approve or reject it in Discord. This answer only decides if they can use the queues."
			: "They have the same name. They can't join a queue until this is answered, but keep a spot they already have."),
		h("h3", {}, `What ${match.ign} did`),
		h("p", { class: "reason" }, withLinks(match.reason))
	);
}
