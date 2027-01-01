import { Collection } from "discord.js";

import type { Command } from "../types/command.types.ts";
import { AdminsCommand } from "./commands/admins.command.ts";
import { AfkCommand } from "./commands/afk.command.ts";
import { AwayCommand } from "./commands/away.command.ts";
import { AwayAdminCommand } from "./commands/away-admin.command.ts";
import { BlacklistCommand } from "./commands/blacklist.command.ts";
import { CallDmsCommand } from "./commands/call-dms.command.ts";
import { ClearCommand } from "./commands/clear.command.ts";
import { DeleteMyDataCommand } from "./commands/delete-my-data.command.ts";
import { DisplaysCommand } from "./commands/displays.command.ts";
import { GuildBlacklistCommand } from "./commands/guild-blacklist.command.ts";
import { HelpCommand } from "./commands/help.command.ts";
import { JoinCommand } from "./commands/join.command.ts";
import { LeaveCommand } from "./commands/leave.command.ts";
import { LoggingCommand } from "./commands/logging.command.ts";
import { MembersCommand } from "./commands/members.command.ts";
import { MoveCommand } from "./commands/move.command.ts";
import { PositionsCommand } from "./commands/positions.command.ts";
import { PrioritizeCommand } from "./commands/prioritize.command.ts";
import { PullCommand } from "./commands/pull.command.ts";
import { QueuesCommand } from "./commands/queues.command.ts";
import { ReportCommand } from "./commands/report.command.ts";
import { ScheduleCommand } from "./commands/schedule.command.ts";
import { ShowCommand } from "./commands/show.command.ts";
import { ShuffleCommand } from "./commands/shuffle.command.ts";
import { ToMeCommand } from "./commands/to-me.command.ts";
import { VoiceCommand } from "./commands/voice.command.ts";
import { WaitlistCommand } from "./commands/waitlist.command.ts";
import { WhitelistCommand } from "./commands/whitelist.command.ts";

export const COMMANDS = new Collection<string, Command>([
	[AdminsCommand.ID, new AdminsCommand()],
	[AfkCommand.ID, new AfkCommand()],
	[AwayCommand.ID, new AwayCommand()],
	[AwayAdminCommand.ID, new AwayAdminCommand()],
	[BlacklistCommand.ID, new BlacklistCommand()],
	[CallDmsCommand.ID, new CallDmsCommand()],
	[ClearCommand.ID, new ClearCommand()],
	[DeleteMyDataCommand.ID, new DeleteMyDataCommand()],
	[DisplaysCommand.ID, new DisplaysCommand()],
	[GuildBlacklistCommand.ID, new GuildBlacklistCommand()],
	[HelpCommand.ID, new HelpCommand()],
	[JoinCommand.ID, new JoinCommand()],
	[LeaveCommand.ID, new LeaveCommand()],
	[LoggingCommand.ID, new LoggingCommand()],
	[MembersCommand.ID, new MembersCommand()],
	[MoveCommand.ID, new MoveCommand()],
	[PositionsCommand.ID, new PositionsCommand()],
	[PrioritizeCommand.ID, new PrioritizeCommand()],
	[PullCommand.ID, new PullCommand()],
	[QueuesCommand.ID, new QueuesCommand()],
	[ReportCommand.ID, new ReportCommand()],
	[ScheduleCommand.ID, new ScheduleCommand()],
	[ShowCommand.ID, new ShowCommand()],
	[ShuffleCommand.ID, new ShuffleCommand()],
	[ToMeCommand.ID, new ToMeCommand()],
	[VoiceCommand.ID, new VoiceCommand()],
	[VoiceCommand.ID, new VoiceCommand()],
	[WaitlistCommand.ID, new WaitlistCommand()],
	[WhitelistCommand.ID, new WhitelistCommand()],
]);
