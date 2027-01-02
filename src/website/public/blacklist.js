import { createBlacklistView } from "/blacklist-view.js";
import { startMemberPage } from "/member-page.js";
import { h } from "/shared.js";

const draw = createBlacklistView(() => page.redraw());

const page = startMemberPage({
	path: "/blacklist",
	intro: "See which players to watch out for.",
	draw: data => [
		h("div", { class: "bl-top" }, h("div", {}, h("h1", {}, "Players to watch out for"), h("p", { class: "muted" }, "An admin checked every report. To report someone, use /report in Discord."))),
		draw(data),
	],
});
