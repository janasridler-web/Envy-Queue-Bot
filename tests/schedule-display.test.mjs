import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { Collection } from "discord.js";

test("schedule visibility migration, queue commands, actual displays and hidden execution", async () => {
	const migrations = fileURLToPath(new URL("../data/migrations/", import.meta.url));
	const dir = mkdtempSync(join(tmpdir(), "schedule-display-"));
	const originalCwd = process.cwd();
	const guildId = "111111111111111111", userId = "222222222222222222", channelId = "333333333333333333";
	try {
		process.chdir(dir);
		mkdirSync("data");
		mkdirSync("old-migrations/meta", { recursive: true });
		const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8"));
		const previous = journal.entries.slice(0, 2);
		for (const { tag } of previous) copyFileSync(join(migrations, tag + ".sql"), "old-migrations/" + tag + ".sql");
		writeFileSync("old-migrations/meta/_journal.json", JSON.stringify({ ...journal, entries: previous }));
		const connection = new Database("data/main.sqlite");
		migrate(drizzle(connection), { migrationsFolder: "old-migrations" });
		connection.prepare("INSERT INTO guild(guild_id,joinTime,last_updated_time) VALUES (?,0,0)").run(guildId);
		connection.prepare("INSERT INTO queue(guild_id,name,color,header) VALUES (?,?,'#FFA500',?)").run(guildId, "Test queue", "Queue header");
		connection.prepare("INSERT INTO queue(guild_id,name,color) VALUES (?,?,'#FFA500')").run(guildId, "Other queue");
		connection.prepare("INSERT INTO member(guild_id,queue_id,user_id,position_time,join_time) VALUES (?,1,?,?,?)").run(guildId, userId, 123, 123);
		connection.prepare("INSERT INTO schedule(guild_id,queue_id,command,cron,timezone) VALUES (?,2,'lock','0 9 * * *','asia/singapore')").run(guildId);
		migrate(drizzle(connection), { migrationsFolder: migrations });
		connection.prepare("INSERT INTO schedule(guild_id,queue_id,command,cron,timezone,subject_id,is_role,priority_order) VALUES (?,1,'prioritize_add','1-59/2 * * * *','asia/singapore',?,0,5)").run(guildId, userId);
		connection.prepare("INSERT INTO schedule(guild_id,queue_id,command,cron,timezone,subject_id,is_role) VALUES (?,1,'prioritize_remove','*/2 * * * *','asia/singapore',?,0)").run(guildId, userId);
		assert.equal(connection.prepare("SELECT schedule_display_toggle FROM queue WHERE id=1").get().schedule_display_toggle, 1);
		assert.equal(connection.prepare("SELECT COUNT(*) AS n FROM schedule").get().n, 3);
		assert.equal(connection.prepare("PRAGMA foreign_key_check").all().length, 0);
		connection.close();

		process.env.DEFAULT_COLOR = "Gold";
		process.env.DEFAULT_SCHEDULE_TIMEZONE = "asia/singapore";
		const { Store } = await import("../src/db/store.ts");
		const { Db } = await import("../src/db/db.ts");
		const { QueuesCommand } = await import("../src/commands/commands/queues.command.ts");
		const { ScheduleCommand } = await import("../src/commands/commands/schedule.command.ts");
		const { ScheduleUtils } = await import("../src/utils/schedule.utils.ts");
		const { DisplayUtils } = await import("../src/utils/display.utils.ts");
		const { ClientUtils } = await import("../src/utils/client.utils.ts");
		const { SelectMenuTransactor } = await import("../src/utils/message-utils/select-menu-transactor.ts");

		const updates = [], sent = [], responses = [];
		const messages = new Map();
		let serial = 444444444444444444n;
		const guild = {
			id: guildId, members: { fetchMe: async () => ({ id: "555555555555555555" }), fetch: async id => ({ id, user: { id, username: `user_${id}` }, roles: { cache: new Set() } }), cache: new Map() },
			channels: { fetch: async () => channel }, roles: { cache: new Map() },
		};
		const channel = {
			id: channelId, guild, permissionsFor: () => ({ has: () => true }),
			messages: { fetch: async id => messages.get(id) },
			send: async message => {
				sent.push(message);
				const created = { id: String(++serial), edit: async update => { sent.push(update); return created; }, delete: async () => {} };
				messages.set(created.id, created);
				return created;
			},
		};
		ClientUtils.getGuild = async () => guild;
		DisplayUtils.requestDisplaysUpdate = value => updates.push(value);
		DisplayUtils.requestDisplayUpdate = value => updates.push(value);
		const store = new Store(guild);
		const command = new QueuesCommand();
		const schema = command.data.toJSON();
		for (const sub of ["add", "set"]) {
			const opts = schema.options.find(o => o.name === sub).options;
			assert.ok(opts.length <= 25, sub + " must fit Discord's slash option limit");
			assert.equal(opts.find(o => o.name === "schedule_display_toggle").type, 5);
		}
		const select = ids => new Collection(ids.map(id => [id, store.dbQueues().get(id)]));
		const interaction = values => ({
			guildId, guild, store, channelId, parser: { cache: new Map(values) },
			options: { getString: () => null, getBoolean: () => null, getInteger: () => null, getRole: () => null, getChannel: () => null },
			respond: async value => responses.push(value),
		});
		store.insertDisplay({ guildId, queueId: 1n, displayChannelId: channelId });
		store.insertDisplay({ guildId, queueId: 2n, displayChannelId: channelId });
		const render = async id => {
			const before = sent.length;
			await DisplayUtils.updateDisplays({ store, queueId: id });
			assert.equal(sent.length, before + 1);
			return sent.at(-1);
		};
		const description = message => message.embeds[0].data.description;
		const initial = await render(1n);
		assert.match(description(initial), /Prioritize/);
		assert.match(description(initial), /Un-prioritize/);
		assert.match(description(initial), /asia\/singapore/);
		assert.match(description(initial), /Queue header/);
		const schedules = [...store.dbSchedules().values()];

		await command.queues_set(interaction([["queues", select([1n])], ["schedule_display_toggle", false]]));
		assert.equal(store.dbQueues().get(1n).scheduleDisplayToggle, false);
		assert.equal(store.dbQueues().get(2n).scheduleDisplayToggle, true);
		assert.ok(updates.some(u => u.queueIds?.includes(1n)));
		assert.match(responses.at(-1).embeds[0].data.description, /schedule display toggle/i);
		const hidden = await render(1n);
		assert.doesNotMatch(description(hidden), /Prioritize|Un-prioritize|asia\/singapore/);
		assert.match(description(hidden), /Queue header/);
		assert.match(description(hidden), /\/join/);
		assert.deepEqual(hidden.components, initial.components);
		assert.deepEqual(hidden.embeds[0].data.fields, initial.embeds[0].data.fields);
		assert.match(description(await render(2n)), /Locks/);
		assert.deepEqual([...store.dbSchedules().values()], schedules);

		const adminResponses = [];
		await new ScheduleCommand().schedule_get({ store, respond: async result => adminResponses.push(result) }, select([1n]));
		assert.ok(JSON.stringify(adminResponses[0].embeds.map(e => e.toJSON())).includes("prioritize_add"));
		await ScheduleUtils.executeScheduledCommand(guildId, 2n);
		assert.equal(store.dbMembers().first().priorityOrder, 5n);
		await ScheduleUtils.executeScheduledCommand(guildId, 3n);
		assert.equal(store.dbMembers().first().priorityOrder, null);
		assert.equal(store.dbQueues().get(1n).scheduleDisplayToggle, false);
		Db.reload();
		assert.equal(store.dbQueues().get(1n).scheduleDisplayToggle, false);

		await command.queues_set(interaction([["queues", select([1n, 2n])], ["schedule_display_toggle", false]]));
		assert.equal(store.dbQueues().get(2n).scheduleDisplayToggle, false);
		await command.queues_set(interaction([["queues", select([1n])], ["schedule_display_toggle", true]]));
		assert.match(description(await render(1n)), /Prioritize/);
		SelectMenuTransactor.prototype.sendAndReceive = async (_, options) => {
			assert.ok(options.some(o => o.name === "schedule_display_toggle"));
			assert.ok(options.length <= 25);
			return ["schedule_display_toggle"];
		};
		SelectMenuTransactor.prototype.updateWithResult = async () => {};
		await command.queues_reset(interaction([["queues", select([2n])]]));
		assert.equal(store.dbQueues().get(2n).scheduleDisplayToggle, true);
		await command.queues_add(interaction([["name", "Hidden from creation"], ["schedule_display_toggle", false]]));
		assert.equal(store.dbQueues().find(q => q.name === "Hidden from creation").scheduleDisplayToggle, false);
		assert.equal(store.dbSchedules().size, 3);
		// Allow the production display manager to flush queued background work before deleting the test DB.
		await new Promise(resolve => setTimeout(resolve, 1700));
	}
	finally {
		process.chdir(originalCwd);
		rmSync(dir, { recursive: true, force: true });
	}
});
