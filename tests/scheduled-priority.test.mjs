import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Collection, Role } from "discord.js";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { ScheduleCommand as Action } from "../src/types/db.types.ts";
import { resolveSchedulePriority } from "../src/utils/schedule-priority.utils.ts";

const role = "123456789012345678";
const user = "234567890123456789";
const otherUser = "345678901234567890";
const roleTarget = { subjectId: role, isRole: true };
const userTarget = { subjectId: user, isRole: false };

// Test pure schedule option validation separately from any Discord connection.
test("priority schedule options and backwards-compatible updates", () => {
  assert.deepEqual(resolveSchedulePriority(Action.Lock, {}), { subjectId: "", isRole: false, priorityOrder: null });
  assert.deepEqual(resolveSchedulePriority(Action.PrioritizeAdd, roleTarget), { ...roleTarget, priorityOrder: 5n });
  assert.deepEqual(resolveSchedulePriority(Action.PrioritizeAdd, { ...userTarget, priorityOrder: 0n }), { ...userTarget, priorityOrder: 0n });
  assert.throws(() => resolveSchedulePriority(Action.PrioritizeAdd, {}), /mentionable/);
  assert.throws(() => resolveSchedulePriority(Action.PrioritizeRemove, { ...roleTarget, priorityOrder: 1n }), /only applies/);
  assert.throws(() => resolveSchedulePriority(Action.Lock, roleTarget), /only available/);
  const previous = { command: Action.PrioritizeAdd, ...roleTarget, priorityOrder: 2n };
  assert.deepEqual(resolveSchedulePriority(Action.PrioritizeAdd, {}, previous), { ...roleTarget, priorityOrder: 2n });
  assert.deepEqual(resolveSchedulePriority(Action.PrioritizeRemove, {}, previous), { ...roleTarget, priorityOrder: null });
  assert.deepEqual(resolveSchedulePriority(Action.Unlock, {}, previous), { subjectId: "", isRole: false, priorityOrder: null });
  assert.deepEqual(resolveSchedulePriority(Action.PrioritizeAdd, userTarget, previous), { ...userTarget, priorityOrder: 2n });
});

test("migration, slash-command registration, scheduling and priority execution with real SQLite", async () => {
  const repoMigrations = fileURLToPath(new URL("../data/migrations/", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "queue-priority-test-"));
  const originalCwd = process.cwd();
  try {
    process.chdir(tmp);
    mkdirSync("data");
    mkdirSync("old-migrations/meta", { recursive: true });
    const journal = JSON.parse(readFileSync(join(repoMigrations, "meta/_journal.json"), "utf8"));
    const initial = journal.entries[0];
    copyFileSync(join(repoMigrations, `${initial.tag}.sql`), `old-migrations/${initial.tag}.sql`);
    writeFileSync("old-migrations/meta/_journal.json", JSON.stringify({ ...journal, entries: [initial] }));
    const connection = new Database("data/main.sqlite");
    const old = drizzle(connection);
    migrate(old, { migrationsFolder: join(tmp, "old-migrations") });
    const guildId = "456789012345678901";
    connection.prepare("INSERT INTO guild(guild_id,joinTime,last_updated_time) VALUES (?,0,0)").run(guildId);
    connection.prepare("INSERT INTO queue(guild_id,name) VALUES (?,?)").run(guildId, "Trading");
    connection.prepare("INSERT INTO schedule(guild_id,queue_id,command,cron,timezone,reason) VALUES (?,1,'lock','0 9 * * *','asia/singapore','preserve')").run(guildId);
    migrate(old, { migrationsFolder: repoMigrations });
    const retained = connection.prepare("SELECT command,cron,timezone,reason,subject_id,is_role,priority_order FROM schedule").get();
    assert.deepEqual(retained, { command: "lock", cron: "0 9 * * *", timezone: "asia/singapore", reason: "preserve", subject_id: "", is_role: 0, priority_order: null });
    connection.close();

    process.env.DEFAULT_COLOR = "Gold";
    process.env.DEFAULT_SCHEDULE_TIMEZONE = "asia/singapore";
    const { Store } = await import("../src/db/store.ts");
    const { ClientUtils } = await import("../src/utils/client.utils.ts");
    const { ScheduleUtils } = await import("../src/utils/schedule.utils.ts");
    const { ScheduleCommand } = await import("../src/commands/commands/schedule.command.ts");
    const { PriorityUtils } = await import("../src/utils/priority.utils.ts");
    const { SelectMenuTransactor } = await import("../src/utils/message-utils/select-menu-transactor.ts");
    const { ScheduleOption } = await import("../src/options/options/schedule.option.ts");
    const command = new ScheduleCommand();
    const addOptions = command.data.toJSON().options.find(option => option.name === "add").options;
    assert.ok(addOptions.find(o => o.name === "command").choices.some(o => o.value === Action.PrioritizeAdd));
    assert.ok(addOptions.find(o => o.name === "command").choices.some(o => o.value === Action.PrioritizeRemove));
    assert.ok(addOptions.find(o => o.name === "mentionable"));
    assert.ok(addOptions.find(o => o.name === "priority_order"));
    const subcommands = command.data.toJSON().options;
    assert.ok(subcommands.find(o => o.name === "get").options.some(o => o.name === "mentionable"));
    assert.ok(subcommands.find(o => o.name === "set").options.some(o => o.name === "priority_order"));
    assert.equal(command.adminOnly, true);

    const notifications = [];
    const guild = {
      id: guildId,
      members: { cache: new Map([[user, { displayName: "Test user" }]]), fetch: async id => ({ id, roles: { cache: new Set(id === user ? [role] : []) } }) },
      roles: { cache: new Map([[role, { name: "VIP" }]]) },
      channels: { fetch: async () => ({ isSendable: () => true, send: async message => notifications.push(message) }) },
    };
    ClientUtils.getGuild = async () => guild;
    const store = new Store(guild);
    const queue = store.dbQueues().get(1n);
    const queue2 = store.insertQueue({ guildId, name: "Other" });
    const member = store.insertMember({ guildId, queueId: queue.id, userId: user });
    const member2 = store.insertMember({ guildId, queueId: queue.id, userId: otherUser });
    const isolatedMember = store.insertMember({ guildId, queueId: queue2.id, userId: user });
    const fields = { guildId, cron: "0 9 * * *", timezone: "asia/singapore", messageChannelId: "567890123456789012" };
    const { insertedSchedules: [addRole] } = ScheduleUtils.insertSchedules(store, [queue], { ...fields, command: Action.PrioritizeAdd, ...roleTarget, priorityOrder: 1n });
    const { insertedSchedules: [addUser] } = ScheduleUtils.insertSchedules(store, [queue], { ...fields, command: Action.PrioritizeAdd, ...userTarget, priorityOrder: 3n });
    const { insertedSchedules: [removeRole] } = ScheduleUtils.insertSchedules(store, [queue], { ...fields, command: Action.PrioritizeRemove, ...roleTarget });
    const { insertedSchedules: [removeUser] } = ScheduleUtils.insertSchedules(store, [queue], { ...fields, command: Action.PrioritizeRemove, ...userTarget });
    assert.ok(addRole.id !== addUser.id);
    const responses = [];
    await command.schedule_get({ store, respond: async value => responses.push(value) }, new Collection([[queue.id, queue]]));
    assert.ok(responses[0].embeds[0].data.description.includes(`<@&${role}>`));
    assert.ok(responses[0].embeds[0].data.description.includes(`<@${user}>`));
    // Exercise the actual slash-command handler with the native Role type.
    const discordRole = Object.assign(Object.create(Role.prototype), { id: role });
    const choiceCache = new Map([["queues", new Collection([[queue.id, queue]])], ["command", Action.PrioritizeAdd], ["cron", "0 10 * * *"], ["timezone", "asia/singapore"], ["mentionable", discordRole], ["priority_order", 0]]);
    await command.schedule_add({
      guildId, store, parser: { cache: choiceCache },
      options: { getString: () => null, getChannel: () => null, getInteger: () => null },
      respond: async value => responses.push(value),
    });
    const slashSchedule = store.dbSchedules().find(entry => entry.cron === "0 10 * * *");
    assert.equal(slashSchedule.subjectId, role);
    assert.equal(slashSchedule.isRole, true);
    assert.equal(slashSchedule.priorityOrder, 0n);
    assert.deepEqual(responses[1].allowedMentions, { parse: [] });
    ScheduleUtils.deleteSchedules(guildId, [slashSchedule.id], store);
    assert.throws(() => ScheduleUtils.insertSchedules(store, [queue], { ...fields, command: Action.PrioritizeAdd, ...roleTarget }), /already exists/i);
    assert.equal(store.dbPrioritized().size, 0);
    await ScheduleUtils.executeScheduledCommand(guildId, addRole.id);
    await ScheduleUtils.executeScheduledCommand(guildId, addRole.id);
    assert.equal(store.dbPrioritized().size, 1);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, 1n);
    assert.equal(store.dbMembers().get(member2.id).priorityOrder, null);
    assert.equal(store.dbMembers().get(isolatedMember.id).priorityOrder, null);
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0].allowedMentions, { parse: [] });
    await ScheduleUtils.executeScheduledCommand(guildId, addUser.id);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, 1n);
    // Existing priority is not overwritten by a repeated scheduled add.
    assert.equal(await PriorityUtils.applyScheduledPriority(store, queue, { ...roleTarget, priorityOrder: 9n }, true), false);
    await ScheduleUtils.executeScheduledCommand(guildId, removeRole.id);
    await ScheduleUtils.executeScheduledCommand(guildId, removeRole.id);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, 3n);
    await ScheduleUtils.executeScheduledCommand(guildId, removeUser.id);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, null);
    assert.equal(store.dbPrioritized().size, 0);
    assert.equal(notifications.length, 4);
    const updated = ScheduleUtils.updateSchedules(store, new Collection([[addUser.id, addUser]]), { priorityOrder: 2n });
    assert.equal(updated.updatedSchedules[0].subjectId, user);
    assert.equal(updated.updatedSchedules[0].priorityOrder, 2n);
    const differentGuild = "678901234567890123";
    await ScheduleUtils.executeScheduledCommand(differentGuild, addRole.id);
    assert.equal(store.dbPrioritized().size, 0);
    // Full slash-command lifecycle with mocked interactions and actual SQLite rows.
    const selectedQueue = new Collection([[queue.id, queue]]);
    const makeInteraction = entries => ({
      guildId, guild, store, parser: { cache: new Map(entries) },
      options: { getString: () => null, getChannel: () => null, getInteger: () => null, getMentionable: () => null },
      respond: async value => responses.push(value),
    });
    const select = (...ids) => new Collection(ids.map(id => [id, store.dbSchedules().get(id)]));
    const label = ScheduleOption.label(makeInteraction([]), addRole, queue.name);
    assert.ok(label.startsWith(`#${addRole.id} prioritize_add role: VIP`));
    responses.length = 0;
    await command.schedule_get(makeInteraction([["queues", selectedQueue], ["command", Action.PrioritizeAdd], ["mentionable", discordRole]]));
    assert.equal(responses.length, 1);
    let listing = responses[0].embeds[0].data.description;
    assert.ok(listing.includes(`#${addRole.id}`));
    assert.ok(listing.includes(`<@&${role}>`));
    assert.ok(listing.includes("Priority order: 1"));
    assert.ok(!listing.includes("prioritize_remove"));
    assert.ok(!listing.includes(`<@${user}>`));
    // The complete batch is rejected rather than partially updated on a duplicate conflict.
    const beforeConflict = store.dbSchedules().get(addUser.id).reason;
    assert.throws(() => ScheduleUtils.updateSchedules(store, select(addUser.id, addRole.id), { ...userTarget, reason: "conflict" }), /already exists/i);
    assert.equal(store.dbSchedules().get(addUser.id).reason, beforeConflict);
    assert.equal(store.dbSchedules().get(addRole.id).subjectId, role);
    // Setting an invalid priority order on a mixed selection makes no changes.
    assert.throws(() => ScheduleUtils.updateSchedules(store, select(addRole.id, removeRole.id), { priorityOrder: 9n }), /only applies/);
    assert.equal(store.dbSchedules().get(addRole.id).priorityOrder, 1n);
    // Edit target, priority order, cron, timezone and reason via /schedule set.
    await command.schedule_set(makeInteraction([["schedules", select(addUser.id)], ["mentionable", { id: otherUser }], ["priority_order", 0], ["cron", "custom"], ["custom_cron", "0 11 * * *"], ["timezone", "america/chicago"], ["reason", "updated"]]));
    let edited = store.dbSchedules().get(addUser.id);
    assert.equal(edited.subjectId, otherUser);
    assert.equal(edited.isRole, false);
    assert.equal(edited.priorityOrder, 0n);
    assert.equal(edited.cron, "0 11 * * *");
    assert.equal(edited.timezone, "america/chicago");
    await assert.rejects(() => command.schedule_set(makeInteraction([["schedules", select(addUser.id)], ["cron", "custom"]])), /custom_cron/);
    assert.equal(store.dbSchedules().get(addUser.id).cron, "0 11 * * *");
    // Test actual reset handler, including mixed selections, cancellation, defaults and target preservation.
    const oldSend = SelectMenuTransactor.prototype.sendAndReceive;
    const oldUpdate = SelectMenuTransactor.prototype.updateWithResult;
    let menuOptions;
    try {
      SelectMenuTransactor.prototype.updateWithResult = async () => {};
      SelectMenuTransactor.prototype.sendAndReceive = async (_label, options) => { menuOptions = options; return undefined; };
      await command.schedule_reset(makeInteraction([["schedules", select(addUser.id)]]));
      assert.equal(store.dbSchedules().get(addUser.id).priorityOrder, 0n);
      assert.ok(menuOptions.some(o => o.value === "priority_order"));
      SelectMenuTransactor.prototype.sendAndReceive = async (_label, options) => { menuOptions = options; return ["priority_order", "timezone", "message_channel_id", "reason"]; };
      await command.schedule_reset(makeInteraction([["schedules", select(addUser.id, removeRole.id)]]));
      edited = store.dbSchedules().get(addUser.id);
      assert.equal(edited.priorityOrder, 5n);
      assert.equal(edited.subjectId, otherUser);
      assert.equal(edited.cron, "0 11 * * *");
      assert.equal(edited.timezone, "asia/singapore");
      assert.equal(edited.reason, null);
      assert.equal(edited.messageChannelId, null);
      const removal = store.dbSchedules().get(removeRole.id);
      assert.equal(removal.priorityOrder, null);
      assert.equal(removal.subjectId, role);
      assert.equal(removal.messageChannelId, null);
      SelectMenuTransactor.prototype.sendAndReceive = async (_label, options) => { menuOptions = options; return undefined; };
      await command.schedule_reset(makeInteraction([["schedules", select(removeRole.id)]]));
      assert.ok(!menuOptions.some(o => o.value === "priority_order"));
    } finally {
      SelectMenuTransactor.prototype.sendAndReceive = oldSend;
      SelectMenuTransactor.prototype.updateWithResult = oldUpdate;
    }
    // Deleting a schedule stops future executions but deliberately retains its existing priority rule.
    await ScheduleUtils.executeScheduledCommand(guildId, addRole.id);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, 1n);
    responses.length = 0;
    await command.schedule_delete(makeInteraction([["schedules", select(addRole.id)]]));
    assert.ok(responses[0].content.includes("Existing priority rules are not changed"));
    assert.equal(store.dbSchedules().has(addRole.id), false);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, 1n);
    await ScheduleUtils.executeScheduledCommand(guildId, removeRole.id);
    assert.equal(store.dbMembers().get(member.id).priorityOrder, null);
    await ScheduleUtils.executeScheduledCommand(guildId, addRole.id);
    assert.equal(store.dbPrioritized().size, 0);
    // Deletion and edits are server-scoped, and a stale selected ID cannot be updated.
    assert.equal(ScheduleUtils.deleteSchedules(differentGuild, [addUser.id]).deletedSchedules.length, 0);
    assert.ok(store.dbSchedules().has(addUser.id));
    assert.throws(() => ScheduleUtils.updateSchedules(store, new Collection([[addRole.id, addRole]]), { reason: "stale" }), /not found/i);
    responses.length = 0;
    await command.schedule_help(makeInteraction([]));
    const help = responses[0].embeds.map(embed => embed.toJSON());
    const helpText = JSON.stringify(help);
    for (const term of ["/schedule add", "/schedule get", "/schedule set", "/schedule reset", "/schedule delete", "prioritize_add", "prioritize_remove", "priority_order", "asia/singapore"]) assert.ok(helpText.includes(term));
    assert.ok(help.flatMap(embed => embed.fields).every(field => field.value.length <= 1024));
    // Check that old/manual scheduling remains readable and that these jobs can be deleted.
    assert.equal(store.dbSchedules().get(1n).command, Action.Lock);
    await command.schedule_delete(makeInteraction([["schedules", select(addUser.id, removeRole.id, removeUser.id)]]));
    assert.equal(store.dbSchedules().size, 1);
  } finally {
    process.chdir(originalCwd);
    rmSync(tmp, { recursive: true, force: true });
  }
});
