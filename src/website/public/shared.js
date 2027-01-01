// Used by the admin site and the queue times page

export function h(tag, props = {}, ...children) {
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

export const button = (label, onclick, props) => h("button", { type: "button", onclick, ...props }, label);

export const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

export function duration(minutes) {
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	return `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`;
}

export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const hourName = hour => `${hour % 12 || 12}${hour < 12 ? "am" : "pm"}`;

/** Buttons for choosing one queue, or all of them. */
export function queueFilter(queues, chosen, onchoose) {
	const pick = (id, label) => button(label, () => onchoose(id), { "aria-pressed": String(chosen === id), "data-key": `grid-queue-${id}` });
	return h("div", { class: "tabs queue-tabs", role: "group", "aria-label": "Queue" }, pick(null, "All queues"), queues.map(queue => pick(queue.id, queue.name)));
}

/** Adds up rows of [hour since 1970, ...numbers] for each hour of the week, in the viewer's own timezone. */
function sumByHour(rows, size) {
	const sums = LONG_DAYS.map(() => Array.from({ length: 24 }, () => new Array(size).fill(0)));
	for (const [hour, ...numbers] of rows) {
		const date = new Date(hour * 3_600_000);
		numbers.forEach((number, index) => { sums[date.getDay()][date.getHours()][index] += number; });
	}
	return sums;
}

/** A grid of the week. `describe` gives each hour its step (1 is green, 5 is red, 0 is empty), text and tooltip. */
function weekGrid({ title, hint, labels, cells, describe }) {
	// Tooltips don't work on phones, so a click shows the same text
	const details = h("p", { class: "small heat-details", role: "status" });
	return h("section", { class: "card wide-card" },
		h("h2", {}, title),
		h("p", { class: "muted small" }, hint),
		h("ul", { class: "heat-key small", "aria-label": "Colors" }, labels.map((label, index) => h("li", {}, h("i", { class: `heat-${index + 1}` }), label))),
		h("div", { class: "scroll-x", tabindex: 0, role: "region", "aria-label": title }, h("table", { class: "heat" },
			h("thead", {}, h("tr", {}, h("td"), cells[0].map((_, hour) => h("th", { scope: "col" }, hourName(hour))))),
			h("tbody", {}, cells.map((row, index) => h("tr", {}, h("th", { scope: "row" }, DAY_NAMES[index]), row.map((cell, hour) => {
				const { step, text, label } = describe(cell);
				const title = `${LONG_DAYS[index]} ${hourName(hour)}: ${label}`;
				return h("td", { class: step ? `heat-${step}` : "", title, onclick: () => { details.textContent = title; } }, text);
			}))))
		)),
		details);
}

/** How many people joined at each hour. `statistics` is what the bot sent. */
export function busyTimes(statistics) {
	const cells = sumByHour(statistics.hours, 1).map(row => row.map(([count]) => count));
	const most = Math.max(...cells.flat());
	const busiest = cells.findIndex(row => row.includes(most));
	return weekGrid({
		title: "Busiest times",
		hint: `People joining a queue at each hour, in your timezone.${most > 0 ? ` Busiest: ${LONG_DAYS[busiest]} at ${hourName(cells[busiest].indexOf(most))}.` : ""}`,
		labels: ["Quiet", "", "", "", "Busy"],
		cells,
		describe: count => ({ step: count && Math.ceil(count / most * 5), text: count ? String(count) : "", label: `${count} joined` }),
	});
}

const WAIT_STEPS = [[30, "Under 30m"], [60, "30m to 1h"], [120, "1h to 2h"], [180, "2h to 3h"], [Infinity, "Over 3h"]];

export function waitTimes(statistics) {
	return weekGrid({
		title: "Average wait by hour",
		hint: "How long it took to get into a party, by the hour people joined the queue, in your timezone. Hours with only a few people are less reliable, so click an hour to see how many.",
		labels: WAIT_STEPS.map(([, label]) => label),
		cells: sumByHour(statistics.waits, 2),
		describe: ([waited, people]) => {
			if (!people) return { step: 0, text: "", label: "nobody went to a party" };
			const average = Math.round(waited / people);
			return {
				step: WAIT_STEPS.findIndex(([limit]) => average < limit) + 1,
				text: average < 60 ? `${average}m` : `${(average / 60).toFixed(1)}h`,
				label: `${duration(average)} on average, ${plural(people, "person", "people")}`,
			};
		},
	});
}
