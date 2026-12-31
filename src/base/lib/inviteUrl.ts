import { PermissionFlagsBits } from "discord.js";

/** Permissions Malcom needs for role sync, moderation, honeypot, reaction roles, and slash commands. */
export const MALCOM_INVITE_PERMISSIONS = (
    PermissionFlagsBits.KickMembers |
    PermissionFlagsBits.BanMembers |
    PermissionFlagsBits.ManageChannels |
    PermissionFlagsBits.AddReactions |
    PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ManageMessages |
    PermissionFlagsBits.EmbedLinks |
    PermissionFlagsBits.AttachFiles |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.ManageNicknames |
    PermissionFlagsBits.ManageRoles |
    PermissionFlagsBits.ChangeNickname
).toString();

export function buildInviteUrl(clientId: string): string {
    return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=${MALCOM_INVITE_PERMISSIONS}&scope=bot%20applications.commands`;
}
