/** The `answered` value of a card that closed because the Paseo host it came from was removed or turned off. */
export const HOST_REMOVED = "host removed";

/** A Paseo card's subtitle names the daemon's host on a line of its own, between the agent line and the request. */
export const hasHostLine = (text: string): boolean => text.includes("\nHost: ");
