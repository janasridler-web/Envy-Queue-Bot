import { button, h } from "/shared.js";

// What the pages for members have in common: logging in, asking the bot for what's new, and the bar at the top

const POLL_MS = 60_000;
const LINKS = { "/times": "Queue times", "/blacklist": "Blacklist" };
const app = document.getElementById("app");

/**
 * `getQuery` is what to ask the bot for, `onresult` can keep something from the answer, and `draw` returns what's on the page.
 * Returns functions to draw the page again, and to ask the bot again.
 */
export function startMemberPage({ path, intro, getQuery = () => "", onresult, draw }) {
	let data; // what the bot last sent
	let loggedOut = false;
	let offline = false;
	let lastJson = "";

	async function refresh() {
		const query = getQuery();
		try {
			const response = await fetch(`/api/members${path}${query}`);
			const result = await response.json();
			if (query !== getQuery()) return; // they've chosen something else since
			loggedOut = response.status === 401;
			if (!response.ok && !loggedOut) throw new Error(result.error);
			const json = JSON.stringify([query, loggedOut, result]);
			if (json === lastJson && !offline) return;
			lastJson = json;
			offline = false;
			if (!loggedOut) {
				data = result;
				onresult?.(result);
			}
		}
		catch {
			offline = true;
		}
		redraw();
	}

	function redraw() {
		// The page is redrawn when something changes, so remember where the keyboard was and how far everything was scrolled
		const key = document.activeElement?.dataset?.key;
		const caret = document.activeElement?.selectionStart;
		const { scrollX, scrollY } = window;
		const getScrollable = () => [...app.querySelectorAll(".scroll-x, .scroll-y")];
		const scrolled = getScrollable().map(({ scrollTop, scrollLeft }) => ({ scrollTop, scrollLeft }));
		app.replaceChildren(...(loggedOut ? [loginPage()] : page()));
		if (key) {
			const element = app.querySelector(`[data-key="${CSS.escape(key)}"]`);
			element?.focus({ preventScroll: true });
			if (caret !== undefined && caret !== null && element?.type === "search") element.setSelectionRange(caret, caret);
		}
		getScrollable().forEach((element, index) => Object.assign(element, scrolled[index]));
		window.scrollTo(scrollX, scrollY);
	}

	function loginPage() {
		const problem = new URLSearchParams(location.search).get("problem");
		return h("div", { class: "login" },
			h("span", { class: "brand" }, LINKS[path]),
			h("p", { class: "muted" }, intro),
			problem === "access" && h("p", { class: "problem", role: "alert" }, "You don't have access. Ask an admin which role you need."),
			problem === "login" && h("p", { class: "problem", role: "alert" }, "The login didn't work. Try again in a moment."),
			h("a", { href: `/login?page=${path.slice(1)}` }, "Log in with Discord")
		);
	}

	async function logOut() {
		await fetch("/api/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
		history.replaceState(null, "", path);
		await refresh();
	}

	function page() {
		const problem = offline && h("p", { class: "offline", role: "alert" }, "I can't reach the bot. This may be out of date.");
		if (!data) return [problem || h("p", { class: "loading" }, "Loading...")];
		return [
			h("header", {},
				h("span", { class: "brand" }, LINKS[path]),
				h("div", { class: "account" },
					h("span", {}, data.server),
					data.pages.filter(other => other !== path).map(other => h("a", { class: "plain", href: other }, LINKS[other])),
					data.isAdmin && h("a", { class: "plain", href: "/" }, "Admin site"),
					button("Log out", logOut, { "data-key": "logout" }))
			),
			problem,
			h("main", {}, draw(data)),
		].filter(Boolean);
	}

	refresh();
	setInterval(() => { if (!document.hidden && !loggedOut) refresh(); }, POLL_MS);
	return { redraw, refresh };
}
