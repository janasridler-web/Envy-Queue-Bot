export namespace WebsiteLinkUtils {
	/** Opens a player on the website's Blacklist page, for people who can log in there. Null if the website is off. */
	export function getPlayerLink(entryId: bigint): string | null {
		const { WEBSITE_URL, DISCORD_CLIENT_SECRET } = process.env;
		if (!WEBSITE_URL || !DISCORD_CLIENT_SECRET || !URL.canParse(WEBSITE_URL)) return null;
		return `${new URL(WEBSITE_URL).origin}/#player-${entryId}`;
	}
}
