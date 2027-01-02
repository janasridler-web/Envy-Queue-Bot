<div align="center">
   <h1>Queue Bot</h1>
</div>

**Queue Bot** is a Discord bot that provides live user queues with powerful and easy customization.
Built with [Discord.js](https://discord.js.org/).

<p align="center">
  <a href="https://discord.gg/RbmfnP3">⛑️ Support server</a> | 
  <a href="https://github.com/ArrowM/Queue-Bot">🗃️ GitHub</a> | 
  <a href="https://www.buymeacoffee.com/Arroww">💖 Donate</a>
</p>

## Getting started

1. [Invite the bot to your server](https://discord.com/oauth2/authorize?client_id=679018301543677959).
2. **Create a Queue.** Create a queue with `/queues add`. You can create as many queues as you want.
3. **Add Members.** Members can join by clicking the 'Join' button beneath queue displays, `/join`, or by entering an integrated voice channel. Admins may enqueue users with `/members add`.
4. **Pull Members.** Members can be pulled by admins by clicking the 'Pull' button under beneath queue displays or via `/pull`.
5. **Explore other commands.** `/help general` explains how to join and leave queues. `/help admin` explains how admins can manage queues.

## Demo

<div align="center">
   <video src="https://github.com/ArrowM/Queue-Bot/assets/42418080/157a3864-dfe9-421e-a0ba-9784b5092e64" width="778"></video>
</div>

## Commands for everyone

`/help` - get helpful info  
`/join` - join a queue  
`/leave` - leave a queue  
`/positions` - get your positions in all queues  
`/show` - show queue(s)  

## Calls, ready checks and holds

- **Call Next** asks the leader for the in-game channel, then pings the next player with **On my way** and **Can't make it** buttons. Either answer takes them off that queue. The channel is only shown to the player once they press **On my way**, and `/positions` shows it again for 30 minutes.
- The player also gets the call by DM, and can answer there. `/call-dms off`, or the button on the DM, stops that for them. They're still pinged in the channel.
- The leader sees the answer privately, with a **Put back** button in case the party falls through.
- **Ready checks** ask people who haven't used the bot for a while if they're still waiting, and remove them if they don't answer. They're sent by DM, or in the queue's channel if the person blocks DMs. Off until set with `/waitlist set`, which can also give people several chances (`ready_check_attempts`).
- **I am holding** lets a member keep their place without being called while they cover for another player. **I need hold** asks for the in-game channel, then asks the Discord channel for someone to do that. Only the person who answers sees which channel to go to, and they're put on hold if they're in a queue. Off until set with `/waitlist holds`, which also sets how many holds each person gets and how often. `/waitlist hold-role` picks a role for each queue to ping when someone presses **I need hold** there; leave the role blank to ping nobody.
- `/waitlist set` also changes how long people have to answer. It can add a note that only shows while a queue is long: over a number of people (`long_queue_over`), when the longest wait passes a time like `2h 30m` (`long_queue_wait`), or either.
- `/waitlist check-channel` picks a channel for ready checks when someone blocks DMs. Without it, or if they can't see that channel, the check goes in the queue's channel.
- `/afk statistics` shows the top 15 players by missed calls (last 7 days and all time) and by missed ready checks (last 30 days). Only the admin who runs it sees it. Misses are also written to the `/logging` channel if one is set.
- `/schedule add` can turn priority on and off for a role or person at set times. See [docs/scheduled-priority.md](docs/scheduled-priority.md).

## Time away

A form for people who'll be away for a while. It's separate from the queues, and doesn't change anyone's place in them.

- `/away-admin channel` posts the form's button in a channel. `/away add` opens the same form anywhere.
- The form asks for the day they leave, the day they're back, and whether they'll have limited activity or be unavailable. `/away list` lets them change or cancel it.
- `/away-admin person` shows when someone is away. `/away-admin day` shows everyone who is away on a day. Both are only visible to the admin who runs them.
- "Today" follows `DEFAULT_SCHEDULE_TIMEZONE`. Finished entries are deleted after 90 days.

After updating, run `npx drizzle-kit migrate` before starting the bot. The Docker image does this by itself.

## Blacklist

Players who can't use any queue, by their name in the game. Members report them, and a role decides.

- `/guild-blacklist setup` picks the role that reviews reports, the private channel where reports are sent, and a channel for the **Report a player** button. Only people with the **Administrator** permission can use it. `/report` opens the same form.
- The form asks for the player's name, their guild, what happened, their Discord account and screenshots. Only the name and what happened are required.
- Each report is posted with **Approve** and **Decline**. Approving asks for one or more categories from a fixed list, which is in `GuildBlacklistUtils.CATEGORIES`. Only the chosen role and Discord administrators can press them, so being a bot admin isn't enough. The person who reported it gets a DM with the decision.
- A player can be reported again after they're on the blacklist. The reviewers aren't pinged for those. Each approved report is kept in the player's history with its own details, categories and screenshots. Reports that are waiting list the other ones about the same player, with what was decided. Declined reports are deleted after 90 days, or sooner with **Delete** on the website.
- After sending a report, people can add who else saw it. It's a separate step because Discord forms only have room for 5 fields.
- **Blacklist**, at `/blacklist` on the website, is a page for members. It has names, guilds, categories and what happened, but never who reported, saw or approved it. Choose which role can see it in the blacklist settings. Until then, only admins and reviewers can open it.
- Answering "Is this them?" can be taken back with **Undo**, on the message or next to **Not them** on the website. The question is asked again.
- Players who are taken off the blacklist can use the queues, but are remembered under **Taken off** on the website. If they apply to join the server again, it's mentioned in the review channel without a ping. **Forget** stops that.
- Someone who applies to join with the same name as a player in a report that's still waiting is mentioned in the review channel as well.
- `/guild-blacklist list`, `find` and `add` show and change the blacklist. Bot admins can see it, but only reviewers can change it. It's also on the website.
- If a player's Discord account is added, that account can't use the queues. Otherwise, the bot looks for their name in people's nicknames, display names and usernames. Anyone with the same name can't join until a reviewer says if it's them. Someone who uses a completely different name isn't noticed.
- The bot can also read the name people give when they **apply to join the server**. On the website, go to **Blacklist** and press **Join applications** to choose the question. It needs the **Kick Members** permission, because Discord only shows applications to bots that have it. It only saves the answer to that question, and never approves, rejects or kicks anyone. Reviewers are asked about applicants who could be on the blacklist, and a name on an application counts like a Discord name.
- `/blacklist` is something else: it blocks Discord accounts or roles from single queues.

## Admin website

An optional website for admins to see and control every queue in one place: calls, moving, removing and restoring people, settings, access lists, schedules, statistics, and a change log. It runs inside the bot, and is off unless both of these are in `.env`:

```
WEBSITE_URL=http://localhost:3000
DISCORD_CLIENT_SECRET=your client secret
```

1. In the [Discord Developer Portal](https://discord.com/developers/applications), open the bot's **OAuth2** page.
2. Under **Redirects**, add the address of the website followed by `/auth/callback`, like `http://localhost:3000/auth/callback`.
3. Copy the **Client Secret** into `.env`. Treat it like the bot's token.

- Only people with the **Administrator** permission or added with `/admins add` can use it. That's checked again before every change.
- With `localhost`, only the computer the bot runs on can open it. Anywhere else, the address has to start with `https://`. The port comes from `PORT` if the host sets it.
- Calls made on the website are answered there, under "On their way" and in the change log.
- People the bot removed for not answering can be restored to their old spot for 2 hours.
- **People** shows everything about one person: their queues, missed calls and activity checks, holds, and absences. It also lists what they did with the bot in the last 24 hours, and what happened to them. That's deleted after 24 hours.
- **Absences** shows who's away on a calendar, and has the setting for the form's channel. People still change their own absences in Discord with `/away list`.
- **Change log** can be filtered by kind of change, admin, period, person and queue. It goes back 90 days.
- **Access** can give a role or person priority all the time, or only between certain times. The second one is saved as two schedules, so it also shows up in `/schedule get`. It also has schedules, and the same lists as `/prioritize`, `/blacklist`, `/whitelist`, `/admins` and `/schedule`.
- **Statistics** counts joins, calls and waiting times for each queue, and for each hour of the week. It starts counting when this version is installed, doesn't store who it was, and keeps 90 days. It also has the lists from `/afk statistics`.
- **Queue times**, at `/times`, is a separate page for members. It only has the busiest times and average waits, without any names. Choose which role can see it in Bot settings. Nobody but admins can open it until you do.

## Commands for admins

Restricted to users with the **Administrator** permission and users added via `/admins add`.

`/admins` - manage admin users and roles  
`/blacklist` - manage blacklisted users and roles  
`/whitelist` - manage whitelisted users and roles  
`/clear` - remove all members from queue(s)  
`/displays` - manage display channels  
`/logging` - manage logging channels  
`/members` - manage queue members  
`/move` - change the position of a queue member  
`/prioritize` - manage prioritized users and roles  
`/pull` - pull members from queue(s)  
`/queues` - manage queues  
`/schedules` - manage scheduled commands  
`/shuffle` - shuffle queue(s)  
`/voice` - manage voice integrations  
