# Scheduled priority actions

The `/schedule add` command now has two new values in its `command` option:

- `prioritize_add`: Add a queue-priority rule for a Discord role or user.
- `prioritize_remove`: Remove the queue-priority rule for a Discord role or user.

Both commands are admin-only, use the existing cron/timezone system, and accept one `mentionable` target per schedule (create separate schedules for multiple users/roles). The existing `queues` option supports a single queue, some queues, or all queues. A role targets its members; no Discord roles are granted or revoked.

### Options

- `mentionable` (required for these actions): select a Discord user or role.
- `priority_order` (add only): lower numbers go first, default 5. A value of 0 is supported. Not required for removal.
- `reason`: optional reason, also stored with new priority rules.
- `message_channel`: optional notification on actual change; mentions do not ping.
- Existing `cron`, `custom_cron`, `timezone`, `queues` options work as before.

A repeated add preserves any already existing rule and its priority order; a repeated remove is a no-op when the rule does not exist. A remove only deletes a rule that a schedule added. Priority set by an admin is never overwritten or removed. Removing a role priority does not remove independently configured user or other-role priority. Current waiting members are re-evaluated by the existing priority system, and future members use the same rules. Nobody is removed from the queue by this action.

The add and remove are independent recurring schedules; there is no implied expiry or paired automatic removal. If the bot was offline when a priority change was due, it applies the latest missed change when it starts (looking back up to 35 days). Other scheduled commands are not replayed. Schedule another action for each additional target. The remaining lifecycle commands are described below.

### Manage priority schedules

| Subcommand | Behavior |
| --- | --- |
| `/schedule get` | Select queues; optionally filter by `command` and/or `mentionable`. Lists each schedule ID, action, target, priority order (add only), cron, timezone, message channel and reason. |
| `/schedule set` | Select one or more schedules; edit the action, target, priority order (add only), cron/timezone, channel or reason. Only supplied fields change. When using a custom cron, select Custom and supply `custom_cron`. Invalid or conflicting bulk edits are rejected atomically. Editing changes future runs, not existing priority rules. |
| `/schedule reset` | Select schedules, then properties. Timezone resets to the configured default; message channel and reason are cleared; priority order resets to 5 on `prioritize_add` only. The target, action and cron are preserved. A mixed reset applies priority order only to add schedules. A cancelled selection does nothing. |
| `/schedule delete` | Cancels and removes the selected schedules. It does not undo an already executed action or change live priority entries. Use `/prioritize delete` to remove an active priority rule. |
| `/schedule help` | Explains all six subcommands, supported actions, priority semantics, a daily VIP scheduling example and cron examples. |

Schedule selection displays a searchable `#ID`, action and target. `SOME` shows at most 25 schedules at a time; search by ID for other schedules, or use `ALL` to select every schedule. A running action may finish if it has already begun when its schedule is changed or deleted.

### Example: VIP priority daily between 09:00 and 10:00 Singapore time

Use the Discord slash-command UI and choose `Custom` for the `cron` option.

| Option | Start | End |
| --- | --- | --- |
| queues | Trading | Trading |
| command | prioritize_add | prioritize_remove |
| cron | Custom | Custom |
| custom_cron | `0 9 * * *` | `0 10 * * *` |
| timezone | `asia/singapore` | `asia/singapore` |
| mentionable | @VIP | @VIP |
| priority_order | 1 | (omit) |

### Installation

The database update runs by itself with Docker. Otherwise run `npx drizzle-kit migrate` before starting the bot. Back up the `data` directory first.

### Offline tests

From the patched repository root using Node.js 24:

```sh
npm ci
npx tsc --noEmit
node --experimental-transform-types --test --test-force-exit tests/scheduled-priority.test.mjs
```

The tests use a temporary SQLite database, a mock guild and no live bot token. They verify migration from the existing schema, both command choices, input validation, priority scheduling for users and roles, idempotency, queue isolation, safe notification settings, retention of overlapping priority rules, actual get/set/reset/delete/help handlers, filtered display, reset cancellation and defaults, atomic bulk-edit rollback, stale IDs and server scoping. A live Discord server should be used to smoke-test actual command registration and cron timing before production use.

### Alternating minute schedules

The installed `node-cron` 3.0.3 library incorrectly starts numeric minute range steps on multiples of the step rather than on the range's starting minute. The scheduler now expands numeric minute range steps before validating and registering tasks. Saved cron strings are unchanged; existing schedules take effect with the corrected timing when the bot restarts. For example, `1-59/2 * * * *` runs on odd minutes and `*/2 * * * *` runs on even minutes. Other cron fields retain the existing library behavior.

For an unchanged older build, use an explicit odd-minute list: `1,3,5,7,9,11,13,15,17,19,21,23,25,27,29,31,33,35,37,39,41,43,45,47,49,51,53,55,57,59 * * * *`.

Regression tests: `node --experimental-transform-types --disable-warning=ExperimentalWarning --test tests/scheduled-cron.test.mjs`.


### Hide or show scheduled commands on the public queue display

```
/queues set queues:Trading schedule_display_toggle:False
/queues set queues:Trading schedule_display_toggle:True
```

Select one, some or all queues. The default is True (existing visible behavior).
This option also works in /queues add, appears in /queues get, and can be restored
to the default through /queues reset. The database stores the preference per
queue. All registered schedules continue running unchanged, and /schedule get
remains available to administrators. Hiding removes only the generated schedule
description section, not queue members, buttons, headers, active Call Next,
or notifications/administrative logging. The normal display refresh lifecycle
is used; older messages deliberately retained under the New display update
mode are not retroactively deleted or edited.
