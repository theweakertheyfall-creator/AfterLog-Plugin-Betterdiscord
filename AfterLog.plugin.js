/**
 * @name AfterLog
 * @version 1.3.7
 * @description Local deletion and edit history for accessible server channels and direct messages.
 * @author Rayan
 */
"use strict";

const NAME = "AfterLog";
const STORAGE_NAME = "MessageLogger"; // Keep existing logs and settings under the original storage key.
const MB = 1024 * 1024;
const DAY = 86400000;
const byteLength = value => new Blob([JSON.stringify(value)]).size;
const ID = /^\d{16,22}$/;
const VIEW_CHANNEL = 1024n;
const CHANNEL_OBFUSCATED = 1 << 17;
const PRIVATE_THREAD = 12;
const DIRECT = "@me";
const isDirect = channel => channel?.type === 1 || channel?.type === 3;
const DEFAULTS = {
    deleted: true, edited: true, media: false, notifications: false,
    direct: true, listedOnly: false,
    background: "#ed4245", accent: "#ed4245",
    guilds: [], channels: [], blockedGuilds: [], blockedChannels: [],
    days: 14, capacity: 24
};
const MENTIONS_ME = "Mentions Me";
const TYPES = [MENTIONS_ME, "Text", "Images", "GIFs", "Emojis", "Stickers", "Embeds", "Videos", "Attachments", "Replies"];
const MEDIA = /^(?:image\/(?:png|jpeg|gif|webp|avif)|video\/(?:mp4|webm|quicktime)|audio\/(?:mpeg|ogg|wav|mp4|webm))$/i;
const MIME_EXT = {png:"image/png", jpg:"image/jpeg", jpeg:"image/jpeg", webp:"image/webp", gif:"image/gif", avif:"image/avif", mp4:"video/mp4", webm:"video/webm", mov:"video/quicktime", mp3:"audio/mpeg", ogg:"audio/ogg", wav:"audio/wav"};
const list = value => Array.isArray(value) ? value : [];
const safeText = (value, max = 8000) => typeof value === "string" ? value.slice(0, max) : "";
const validAvatar = /^(?:a_)?[a-f0-9]{32}$/i;
const ids = value => [...new Set(String(value ?? "").split(/[\s,]+/).filter(id => ID.test(id)))];
const integer = (value, fallback, min, max) => Number.isFinite(+value) ? Math.max(min, Math.min(max, Math.floor(+value))) : fallback;
const hex = (value, fallback) => /^#[\da-f]{6}$/i.test(value || "") ? value : fallback;
const when = value => {
    const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : value?.valueOf?.();
    return Number.isFinite(time) && time > 0 ? time : 0;
};
const snowTime = id => Number(BigInt(id) >> 22n) + 1420070400000;
const date = new Intl.DateTimeFormat(undefined, {dateStyle:"medium", timeStyle:"short"});
const keyFor = (channel, id) => channel + "/" + id;
const CHAT_ROW = 'li[id^="chat-messages-"],[role="listitem"][id^="chat-messages-"],[data-list-item-id^="chat-messages___"]';
const CHAT_LIST = '[data-list-id="chat-messages"],ol[class*="scrollerInner_"]';
const OWN_UI = ".ml-panel,.ml-inline,.ml-inline-history,.ml-toolbar";
const CHAT_UI = CHAT_LIST + ',[class*="toolbar_"],[class*="chatContent_"],[class*="messagesWrapper_"]';

function chatRowIdentity(node) {
    for (const value of [node.id, node.dataset.listItemId]) {
        if (!value?.startsWith("chat-messages")) continue;
        const match = /^(?:chat-messages___)?(?:chat-messages-)?(?:(\d{16,22})-)?(\d{16,22})$/.exec(value);
        if (match) return {room:match[1], id:match[2]};
    }
    return null;
}

function settings(source = {}) {
    return {
        deleted: source.deleted !== false, edited: source.edited !== false,
        media: source.media === true, notifications: source.notifications === true,
        direct: source.direct !== false, listedOnly: source.listedOnly === true,
        background: hex(source.background, DEFAULTS.background), accent: hex(source.accent, DEFAULTS.accent),
        guilds: ids(source.guilds), channels: ids(source.channels),
        blockedGuilds: ids(source.blockedGuilds), blockedChannels: ids(source.blockedChannels),
        days: integer(source.days, DEFAULTS.days, 0, 365), capacity: integer(source.capacity, DEFAULTS.capacity, 1, 128)
    };
}

function discordMedia(value) {
    try {
        const url = new URL(value);
        if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
            /^(?:(?:cdn|media)\.discordapp\.(?:com|net)|images-ext-[12]\.discordapp\.net)$/.test(url.hostname) &&
            (/^\/(?:attachments|avatars|icons|embed\/avatars|emojis|stickers|external)\//.test(url.pathname) ||
            /^\/guilds\/\d{16,22}\/users\/\d{16,22}\/avatars\/(?:a_)?[a-f0-9]{32}\.(?:png|jpe?g|gif|webp|avif)$/i.test(url.pathname))) {
            return url.href;
        }
    } catch {}
    return "";
}

function mediaItem(item, origin) {
    const url = discordMedia(item?.url) || discordMedia(item?.proxy_url || item?.proxyURL);
    const rawName = safeText(item?.filename || item?.title, 256);
    const name = rawName || (origin === "attachment" ? "Attachment" : "Embedded media");
    const ext = (rawName || url.split("?")[0]).split(".").pop()?.toLowerCase();
    const mime = safeText(item?.content_type || item?.contentType, 100).split(";")[0].toLowerCase() || MIME_EXT[ext] || "";
    return {
        name, url, mime, origin, size: integer(item?.size, 0, 0, Number.MAX_SAFE_INTEGER),
        width:integer(item?.width, 0, 0, 20000), height:integer(item?.height, 0, 0, 20000),
        spoiler: name.startsWith("SPOILER_"), description: safeText(item?.description, 500)
    };
}

function snapshot(message, resolveReply, mentions) {
    const content = safeText(message.content);
    const media = list(message.attachments).slice(0, 20).map(item => mediaItem(item, "attachment"));
    const embeds = list(message.embeds).slice(0, 12).map(embed => {
        for (const item of [embed.video, embed.image, embed.thumbnail]) {
            if (item) media.push(mediaItem(item, "embed"));
        }
        return {
            title:safeText(embed.title || embed.author?.name || embed.provider?.name, 256),
            description:safeText(embed.description, 4096),
            fields:list(embed.fields).slice(0, 20).map(field => [safeText(field.name, 256), safeText(field.value, 1024)]),
            gif:embed.type === "gifv" || /tenor\.com|giphy\.com/i.test(embed.url || "")
        };
    });
    const stickers = list(message.stickerItems || message.sticker_items || message.stickers).slice(0, 5).map(item => {
        const format = item.format_type ?? item.formatType ?? item.format;
        const extension = format === 4 ? "gif" : format === 1 || format === 2 ? "png" : "";
        return {name:safeText(item.name, 100) || "Sticker", url:extension && ID.test(item.id || "") ?
            (format === 4 ? "https://media.discordapp.net" : "https://cdn.discordapp.com") + "/stickers/" + item.id + "." + extension : ""};
    });
    const ref = message.messageReference || message.message_reference;
    const reply = ref ? resolveReply(ref) : null;
    return {content, media, embeds, stickers, reply, ...mentions, at:when(message.editedTimestamp ?? message.edited_timestamp)};
}

function typeSet(version) {
    const types = new Set();
    if (version.content.trim()) types.add("Text");
    if (/<a?:[\w]+:\d+>|[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(version.content)) types.add("Emojis");
    if (version.reply) types.add("Replies");
    if (version.stickers.length) types.add("Stickers");
    if (version.embeds.length) types.add("Embeds");
    if (version.embeds.some(embed => embed.gif)) types.add("GIFs");
    for (const item of version.media) {
        if (item.origin === "attachment") types.add("Attachments");
        if (item.mime.startsWith("image/")) types.add("Images");
        if (item.mime === "image/gif") types.add("GIFs");
        if (item.mime.startsWith("video/")) types.add("Videos");
    }
    return types;
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function button(label, action, className = "") {
    const node = element("button", "ml-btn " + className, label);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
}

function placeNode(parent, node, anchor) {
    if (node.parentNode === parent && node.isConnected && typeof parent.moveBefore === "function") {
        parent.moveBefore(node, anchor);
    } else parent.insertBefore(node, anchor);
}

function filterPicker(id, label, onChange, placeholder = "") {
    const root = element("div", "ml-field ml-picker");
    const heading = element("span", "", label);
    heading.id = id + "-label";
    const value = element("span", "ml-picker-value");
    value.id = id + "-value";
    const chevron = element("span", "ml-picker-chevron");
    chevron.setAttribute("aria-hidden", "true");
    const popup = element("div", "ml-picker-popup");
    popup.hidden = true;
    const menu = element("div", "ml-picker-list");
    menu.id = id + "-list";
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-labelledby", heading.id);
    const search = placeholder ? element("input", "ml-picker-search") : null;
    if (search) {
        search.type = "search";
        search.placeholder = placeholder;
        search.setAttribute("aria-label", placeholder);
        search.addEventListener("input", () => renderMenu());
        popup.append(search);
    }
    popup.append(menu);

    let entries = [];
    let selected = "";
    let signature = "";
    let updating = false;
    const art = entry => {
        if (!entry.icon && !entry.initials) return null;
        const badge = element("span", "ml-picker-icon", entry.initials);
        badge.setAttribute("aria-hidden", "true");
        if (entry.icon) {
            const image = element("img");
            image.alt = "";
            image.loading = "lazy";
            image.referrerPolicy = "no-referrer";
            image.addEventListener("error", () => image.remove(), {once:true});
            image.src = entry.icon;
            badge.append(image);
        }
        return badge;
    };
    const close = (focus = false) => {
        if (popup.hidden) return;
        popup.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
        if (focus) trigger.focus({preventScroll:true});
    };
    const trigger = button("", () => popup.hidden ? open() : close(true), "ml-picker-trigger");
    trigger.setAttribute("aria-labelledby", heading.id + " " + value.id);
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-controls", menu.id);
    trigger.setAttribute("aria-expanded", "false");
    trigger.append(value, chevron);
    root.append(heading, trigger, popup);

    function renderMenu() {
        const query = search?.value.trim().toLocaleLowerCase() || "";
        const matches = entries.filter(entry => entry.label.toLocaleLowerCase().includes(query));
        const options = matches.map(entry => {
            const option = button("", () => {
                close(true);
                onChange(entry.id);
            }, "ml-picker-option");
            option.tabIndex = -1;
            option.dataset.value = entry.id;
            option.setAttribute("role", "option");
            option.setAttribute("aria-selected", String(entry.id === selected));
            const badge = art(entry);
            if (badge) option.append(badge);
            option.append(element("span", "ml-picker-label", entry.label));
            if (entry.count != null) option.append(element("span", "ml-picker-count", String(entry.count)));
            return option;
        });
        menu.replaceChildren(...(options.length ? options : [element("div", "ml-picker-empty", "No matches")]));
        return options;
    }

    function open(focusOption = false) {
        if (trigger.disabled) return;
        if (search) search.value = "";
        popup.hidden = false;
        trigger.setAttribute("aria-expanded", "true");
        const options = renderMenu();
        const initial = options.find(option => option.dataset.value === selected) || options[0];
        if (search && !focusOption) search.focus();
        else if (initial) initial.focus();
    }

    root.addEventListener("focusout", event => {
        if (!updating && !root.contains(event.relatedTarget)) close();
    });
    root.addEventListener("keydown", event => {
        if (popup.hidden && event.target === trigger && ["ArrowDown","ArrowUp"].includes(event.key)) {
            event.preventDefault();
            open(true);
            return;
        }
        if (popup.hidden) return;
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close(true);
            return;
        }
        const options = [...menu.querySelectorAll('[role="option"]')];
        if (!options.length) return;
        const index = options.indexOf(document.activeElement);
        if (event.key === "Enter" && document.activeElement === search) {
            event.preventDefault();
            options[0].click();
        } else if (["ArrowDown","ArrowUp"].includes(event.key) ||
            (index >= 0 && ["Home","End"].includes(event.key))) {
            event.preventDefault();
            const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 :
                event.key === "ArrowDown" ? Math.min(index + 1, options.length - 1) : index - 1;
            if (next < 0 && search && index === 0) search.focus();
            else options[next < 0 ? options.length - 1 : next].focus();
        }
    });

    return {
        root, close,
        update(next, valueId) {
            const nextSignature = JSON.stringify([next,valueId]);
            if (nextSignature === signature) return;
            signature = nextSignature;
            entries = next;
            selected = valueId;
            const current = entries.find(entry => entry.id === selected) || entries[0];
            value.replaceChildren();
            if (current) {
                const badge = art(current);
                if (badge) value.append(badge);
                value.append(element("span", "ml-picker-label", current.label));
            }
            trigger.disabled = entries.length < 2;
            if (popup.hidden) return;
            if (trigger.disabled) { close(); return; }
            const focused = menu.contains(document.activeElement) ? document.activeElement : null;
            updating = true;
            try {
                const options = renderMenu();
                if (focused) {
                    const same = options.find(option => option.dataset.value === focused.dataset.value);
                    (same || search || options[0] || trigger).focus({preventScroll:true});
                }
            } finally {
                updating = false;
            }
        }
    };
}

function* messageTokens(value) {
    const pattern = /<(a?):([\w]{1,32}):(\d{16,22})>|<(@[!&]?|#)(\d{16,22})>|(?<!\x60)(\x60{1,16})(?!\x60)[\s\S]*?(?<!\x60)\6(?!\x60)|(?<![\w@])@(everyone|here)\b/g;
    for (const match of value.matchAll(pattern)) {
        if (match[6]) continue;
        let backslashes = 0;
        for (let i = match.index - 1; i >= 0 && value[i] === "\\"; i--) backslashes++;
        if (backslashes % 2 === 0) yield match;
    }
}

module.exports = class AfterLog {
    constructor() {
        this.api = new BdApi(NAME);
        this.logs = new Map();
        this.pending = new Map();
        this.inline = new Map();
        this.editInline = new Map();
        this.mediaDimensions = new Map();
        this.cleanup = [];
        this.s = settings();
        this.panelState = {tab:"all", server:"", channel:"", search:"", user:"", from:"", to:"", type:"", limit:35};
    }

    start() {
        if (this.active) return;
        this.startupError = "";
        try {
            const w = this.api.Webpack;
            this.messages = w.getStore("MessageStore");
            this.channels = w.getStore("ChannelStore");
            this.guilds = w.getStore("GuildStore");
            this.members = w.getStore("GuildMemberStore");
            this.roles = w.getStore("GuildRoleStore");
            this.guildSettings = w.getStore("UserGuildSettingsStore");
            this.sortedGuilds = w.getStore("SortedGuildStore");
            this.users = w.getStore("UserStore");
            this.relationships = w.getStore("RelationshipStore");
            this.accessibility = w.getStore("AccessibilityStore");
            this.selected = w.getStore("SelectedChannelStore");
            this.permissions = w.getStore("PermissionStore");
            this.threads = w.getStore("JoinedThreadsStore") || w.getStore("ThreadMemberStore");
            this.dispatcher = w.getByKeys("dispatch", "subscribe", "register", {searchExports:true}) ||
                this.messages?._dispatcher || w.getByKeys("dispatch", "subscribe", {searchExports:true});
            const required = [
                [this.messages, "getMessage", "message store"],
                [this.channels, "getChannel", "channel store"],
                [this.guilds, "getGuild", "server store"],
                [this.users, "getCurrentUser", "account store"],
                [this.selected, "getChannelId", "selected channel"],
                [this.permissions, "can", "channel permissions"],
                [this.dispatcher, "dispatch", "message event dispatcher"]
            ];
            const missing = required.filter(([target, method]) => typeof target?.[method] !== "function");
            if (missing.length) throw new Error("Discord integration unavailable: " + missing.map(([, , label]) => label).join(", ") + ".");
            this.active = true;
            this.session = Symbol(NAME);
            this.api.DOM.addStyle(CONTROL_STYLES + STYLES);
            this.switchAccount();
            const patch = this.api.Patcher.before(this.dispatcher, "dispatch", (_, [event]) => this.captureSafely(event));
            if (!patch) throw new Error("Could not attach the message event listener.");
            this.cleanup.push(patch);
            this.cleanup.push(this.api.ContextMenu.patch("message", (tree, props) => this.patchMessageMenu(tree, props)));
            for (const store of [this.users, this.selected, this.permissions, this.guilds, this.channels, this.threads,
                this.members, this.relationships, this.accessibility]) {
                if (!store?.addChangeListener || !store.removeChangeListener) continue;
                const tick = () => this.schedule(true);
                store.addChangeListener(tick);
                this.cleanup.push(() => store.removeChangeListener(tick));
            }
            if (this.messages.addChangeListener && this.messages.removeChangeListener) {
                let previousPage = "";
                const tick = () => {
                    const channel = this.selected.getChannelId();
                    if (!ID.test(channel || "")) return;
                    const page = this.historyPage(channel);
                    const signature = [channel, page.loading, page.ready, page.older, page.newer, page.empty].join("|");
                    if (signature === previousPage) return;
                    previousPage = signature;
                    this.schedule();
                };
                this.messages.addChangeListener(tick);
                this.cleanup.push(() => this.messages.removeChangeListener(tick));
            }
            this.observer = new MutationObserver(records => {
                if (this.chatChanged(records)) this.schedule();
            });
            this.observer.observe(document.body, {childList:true, subtree:true, attributes:true,
                attributeFilter:["id","data-list-id","data-list-item-id"]});
            this.expiryTimer = setInterval(() => {
                if (this.prune()) { this.save(); this.schedule(true); }
            }, 30000);
            this.schedule(true);
            this.profileAction = this.nativeAction('type:"USER_PROFILE_MODAL_OPEN"');
            this.mediaViewer = this.nativeAction("hasMediaOptions", "shouldHideMediaOptions");
            console.info(NAME, "Discord message hooks installed.",
                this.resolveNavigation() ? "In-app navigation ready." : "In-app navigation unavailable.",
                "Profile action:", Boolean(this.profileAction), "Media viewer:", Boolean(this.mediaViewer));
        } catch (error) {
            this.startupError = error instanceof Error ? error.message : "Discord integration could not start.";
            console.error(NAME, error);
            this.stop();
            this.toast(`${NAME} could not start. Open its settings for details.`, "error");
        }
    }

    stop() {
        this.active = false;
        this.session = null;
        this.cancelJump();
        this.pinnedJumpKey = null;
        this.clearJumpHighlight();
        this.observer?.disconnect();
        this.observer = null;
        this.renderQueued = false;
        this.refreshPanel = false;
        clearInterval(this.expiryTimer);
        for (const clean of this.cleanup.splice(0).reverse()) {
            try { clean?.(); } catch (error) { console.error(NAME, error); }
        }
        this.abortMedia();
        if (this.ownMenu) this.api.ContextMenu.close();
        this.ownMenu = false;
        try { this.closePanel(false); } finally {
            this.removeToolbar();
            this.clearInline();
            this.api.DOM.removeStyle();
            this.logs.clear();
            this.mediaDimensions.clear();
            this.owner = "";
        }
    }

    toast(content, type = "info") {
        this.api.UI.showToast(content, {type, timeout:3500});
    }

    switchAccount() {
        const id = this.users?.getCurrentUser()?.id;
        const owner = ID.test(id || "") ? id : "";
        if (owner === this.owner) return;
        this.cancelJump();
        this.pinnedJumpKey = null;
        this.clearJumpHighlight();
        this.abortMedia();
        this.clearInline();
        this.mediaDimensions.clear();
        this.closePanel(false);
        if (this.ownMenu) this.api.ContextMenu.close();
        this.ownMenu = false;
        this.owner = owner;
        this.logs.clear();
        this.s = settings();
        Object.assign(this.panelState, {server:"", channel:"", search:"", user:"", from:"", to:"", type:"", limit:35});
        if (!owner) return;
        const data = BdApi.Data.load(STORAGE_NAME, "account-" + owner);
        this.s = settings(data?.settings);
        for (const record of list(data?.logs)) {
            if (ID.test(record?.id || "") && ID.test(record.channel || "") &&
                (record.guild === DIRECT || ID.test(record.guild || "")) &&
                record.author && record.current && Array.isArray(record.history) && Number.isFinite(record.changed)) {
                record.size = this.recordSize(record);
                this.logs.set(keyFor(record.channel, record.id), record);
            }
        }
        if (this.prune()) this.save();
    }

    recordSize(record) {
        const {size, ...persisted} = record;
        return byteLength(persisted) + 1;
    }

    save() {
        if (!this.owner) return false;
        try {
            BdApi.Data.save(STORAGE_NAME, "account-" + this.owner,
                {settings:this.s, logs:[...this.logs.values()].map(({size, ...record}) => record)});
            this.storageFault = false;
            return true;
        } catch (error) {
            console.error(NAME, "Local storage operation failed", error);
            if (!this.storageFault) this.toast(`${NAME} could not write to local storage.`, "error");
            this.storageFault = true;
            return false;
        }
    }

    channelAccess(channelId) {
        if (!this.owner || this.users.getCurrentUser()?.id !== this.owner || !ID.test(channelId || "")) return null;
        try {
            const channel = this.channels.getChannel(channelId);
            if (!channel || channel.id !== channelId || (Number(channel.flags) & CHANNEL_OBFUSCATED)) return null;
            const guild = channel?.guild_id ?? channel?.guildId;
            if (!guild && isDirect(channel)) return {channel, guild:DIRECT};
            if (!ID.test(guild || "") || !this.guilds.getGuild(guild) ||
                !this.permissions.can(VIEW_CHANNEL, channel)) return null;
            if (channel.type === PRIVATE_THREAD && this.threads?.hasJoined?.(channelId) !== true) return null;
            return {channel, guild};
        } catch {
            return null;
        }
    }

    blocked({guild, channel}) {
        return this.s.blockedGuilds.includes(guild) || this.s.blockedChannels.includes(channel.id) ||
            this.s.blockedChannels.includes(channel.parent_id ?? channel.parentId);
    }

    allowed(channelId) {
        if (this.s.blockedChannels.includes(channelId)) return null;
        const access = this.channelAccess(channelId);
        return access && this.inScope(access.guild, channelId) && !this.blocked(access) ? access : null;
    }

    inScope(guild, channel) {
        return guild === DIRECT || !this.s.listedOnly ||
            (this.s.guilds.includes(guild) && this.s.channels.includes(channel));
    }

    visible(record) {
        return this.allowed(record.channel)?.guild === record.guild;
    }

    captureSafely(event) {
        if (!this.active || !event || !["MESSAGE_DELETE","MESSAGE_DELETE_BULK","MESSAGE_UPDATE"].includes(event.type)) return;
        try {
            this.switchAccount();
            const edit = event.type === "MESSAGE_UPDATE";
            if (edit ? !this.s.edited : !this.s.deleted) return;
            const raw = event.message;
            const channelId = event.channelId ?? event.channel_id ?? raw?.channel_id ?? raw?.channelId;
            const access = this.allowed(channelId);
            if (!access || (access.guild === DIRECT && !this.s.direct)) return;
            const targets = edit ? [raw?.id] : event.type === "MESSAGE_DELETE_BULK" ? list(event.ids) : [event.id];
            const updated = [];
            for (const id of targets) {
                if (!ID.test(id || "")) continue;
                const before = this.messages.getMessage(channelId, id);
                if (!before?.author || (Number(before.flags) & 64) || (Number(raw?.flags) & 64)) continue;
                const record = this.captureOne(channelId, access.guild, id, before, edit ? raw : null);
                if (record) updated.push(record);
            }
            if (!updated.length) return;
            this.prune();
            this.save();
            this.schedule(true);
            for (const record of updated) this.queueMedia(record);
            if (this.s.notifications) this.toast(updated.length + (edit ? " message edit" : " message deletion") + (updated.length > 1 ? "s" : "") + " logged");
        } catch (error) {
            console.error(NAME, "Message capture failed", error);
        }
    }

    captureOne(channel, guild, id, before, incoming) {
        const key = keyFor(channel, id);
        const previous = this.logs.get(key);
        if (previous?.deleted) return null;
        const resolveReply = ref => {
            const replyChannel = ref.channel_id ?? ref.channelId ?? channel;
            const replyId = ref.message_id ?? ref.messageId;
            const reply = replyChannel === channel && ID.test(replyId || "") && this.messages.getMessage(channel, replyId);
            return reply && !(Number(reply.flags) & 64) ? {
                name:this.messageAuthor(reply.author, guild).name,
                content:safeText(reply.content, 500) || (list(reply.attachments).length ? "Attachment" : "Message"),
                id:replyId
            } : {name:"Original message", content:"Preview unavailable", id:""};
        };
        const old = snapshot(before, resolveReply, this.mentionSnapshot(before, guild));
        let current = old;
        const history = previous ? [...previous.history] : [];
        if (incoming) {
            const editTime = when(incoming.edited_timestamp ?? incoming.editedTimestamp);
            if (!editTime || editTime <= old.at || (previous && editTime <= previous.current.at)) return null;
            const sameText = incoming.content == null || incoming.content === before.content;
            const merged = {
                author:before.author, channel_id:channel,
                content:incoming.content ?? before.content,
                mentions:incoming.mentions ?? (sameText ? before.mentions : undefined),
                mentionRoles:incoming.mention_roles ?? incoming.mentionRoles ?? (sameText ? before.mentionRoles : undefined),
                mentionEveryone:incoming.mention_everyone ?? incoming.mentionEveryone ?? (sameText ? before.mentionEveryone : undefined),
                mentioned:incoming.mentioned ?? (sameText && incoming.mentions == null && incoming.mention_roles == null &&
                    incoming.mentionRoles == null && incoming.mention_everyone == null && incoming.mentionEveryone == null ?
                    before.mentioned : undefined),
                attachments:incoming.attachments ?? before.attachments,
                embeds:incoming.embeds ?? before.embeds,
                stickerItems:incoming.sticker_items ?? incoming.stickerItems ?? before.stickerItems ?? before.sticker_items ?? before.stickers,
                messageReference:incoming.message_reference ?? before.messageReference ?? before.message_reference,
                editedTimestamp:editTime
            };
            current = snapshot(merged, resolveReply, this.mentionSnapshot(merged, guild));
            if (JSON.stringify([old.content, old.media.map(item => item.name), old.stickers, old.embeds]) ===
                JSON.stringify([current.content, current.media.map(item => item.name), current.stickers, current.embeds]) &&
                old.pingedMe === current.pingedMe &&
                list(before.attachments).map(item => item.id).join(",") === list(merged.attachments).map(item => item.id).join(",")) return null;
            history.push(old);
        }
        const record = {
            id, channel, guild, author:this.messageAuthor(before.author, guild),
            sent:when(before.timestamp) || snowTime(id), changed:Date.now(),
            deleted:!incoming, history, current, cache:previous?.cache || {}, revision:(previous?.revision ?? 0) + 1
        };
        this.logs.set(key, record);
        record.size = this.recordSize(record);
        return record;
    }

    prune() {
        const cutoff = this.s.days ? Date.now() - this.s.days * DAY : -Infinity;
        let total = byteLength(this.s) + 64;
        const budget = this.s.capacity * MB;
        let changed = false;
        for (const [key, record] of this.logs) {
            if (record.changed < cutoff) {
                this.remove(key);
                changed = true;
            } else total += record.size;
        }
        if (total <= budget) return changed;
        const ordered = [...this.logs.entries()].sort((a, b) => a[1].changed - b[1].changed);
        // Discard cached bytes before evicting message history.
        for (const [, record] of ordered) {
            if (!Object.keys(record.cache || {}).length) continue;
            total -= record.size;
            record.cache = {};
            record.revision++;
            record.size = this.recordSize(record);
            total += record.size;
            changed = true;
            if (total <= budget) return true;
        }
        for (const [key, record] of ordered) {
            total -= record.size;
            this.remove(key);
            if (total <= budget) break;
        }
        return true;
    }

    abortMedia() {
        for (const job of this.pending.values()) job.controller.abort();
        this.pending.clear();
    }

    cancelMedia(key) {
        this.pending.get(key)?.controller.abort();
        this.pending.delete(key);
    }

    remove(key) {
        this.cancelMedia(key);
        this.logs.delete(key);
    }

    mediaCandidates(versions) {
        const candidates = new Map();
        for (const version of versions) {
            for (const item of version.media) if (item.url) candidates.set(item.url, item);
            for (const sticker of version.stickers) if (sticker.url) candidates.set(sticker.url, {...sticker, size:0});
            for (const match of version.content.matchAll(/<(a?):([\w]{1,32}):(\d{16,22})>/g)) {
                const url = this.emojiURL(match);
                candidates.set(url, {url, size:0});
            }
        }
        return candidates;
    }

    queueMedia(record) {
        const key = keyFor(record.channel, record.id);
        if (!this.s.media || !this.visible(record) || !this.logs.has(key) || this.pending.has(key) || this.pending.size >= 3) return;
        const owner = this.owner;
        const controller = new AbortController();
        const job = {controller};
        this.pending.set(key, job);
        const candidates = this.mediaCandidates([record.current, ...record.history.slice(-4)]);
        const run = async () => {
            for (const item of [...candidates.values()].slice(0, 12)) {
                const live = this.logs.get(key);
                if (!this.active || this.owner !== owner || controller.signal.aborted || !live || !this.visible(live) || !this.s.media) return;
                const max = Math.min(8 * MB, Math.floor(this.s.capacity * MB / 3));
                if (live.cache?.[item.url] || item.size > max) continue;
                try {
                    const data = await this.fetchMedia(item.url, max, controller.signal);
                    const current = this.logs.get(key);
                    if (!data || !this.active || this.owner !== owner || controller.signal.aborted ||
                        !current || !this.visible(current) || !this.s.media) continue;
                    const used = [...this.logs.values()].reduce((sum, entry) => sum + entry.size, byteLength(this.s) + 64);
                    if (used + data.length + item.url.length + 8 > this.s.capacity * MB) continue;
                    current.cache = {...current.cache, [item.url]:data};
                    current.revision++;
                    current.size = this.recordSize(current);
                    this.save();
                    this.schedule(true);
                } catch {
                    // Expired URLs, unsupported response types, and aborted downloads leave a reference.
                }
            }
        };
        void run().catch(error => console.error(NAME, "Media cache failed", error)).finally(() => {
            if (this.pending.get(key) === job) this.pending.delete(key);
        });
    }

    emojiURL(match) {
        return "https://cdn.discordapp.com/emojis/" + match[3] + (match[1] ? ".gif" : ".webp") + "?size=40";
    }

    async fetchMedia(url, max, signal) {
        if (!discordMedia(url) || signal.aborted) return null;
        const response = await fetch(url, {credentials:"omit", redirect:"error", cache:"no-store",
            referrerPolicy:"no-referrer", signal:AbortSignal.any([signal, AbortSignal.timeout(12000)])});
        const type = response.headers.get("content-type")?.split(";")[0]?.trim() || "";
        const length = Number(response.headers.get("content-length"));
        if (!response.ok || !response.body || length > max || !discordMedia(url)) {
            await response.body?.cancel();
            return null;
        }
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        try {
            for (;;) {
                const {value, done} = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > max) return null;
                chunks.push(value);
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
        if (!size) return null;
        const mime = MEDIA.test(type) ? type.toLowerCase() : "application/octet-stream";
        return new Promise((resolve, reject) => {
            const file = new FileReader();
            file.onload = () => resolve(file.result);
            file.onerror = () => reject(file.error);
            file.readAsDataURL(new Blob(chunks, {type:mime}));
        });
    }


    chatChanged(records) {
        if ((this.toolbar && !this.toolbar.isConnected) || (this.timeline && !this.timeline.host.isConnected)) return true;
        return records.some(record => {
            if (record.target.closest?.(OWN_UI)) return false;
            const inChat = record.target.closest?.(CHAT_UI);
            if (record.type === "attributes") return Boolean(inChat || record.target.matches?.(CHAT_ROW));
            if ([...record.removedNodes].some(node => !node.isConnected &&
                node.matches?.(".ml-inline,.ml-inline-history"))) return true;
            return [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 &&
                !node.matches(OWN_UI) && (inChat || node.matches(CHAT_UI) || node.querySelector(CHAT_UI)));
        });
    }

    schedule(refresh = false) {
        if (!this.active) return;
        this.refreshPanel ||= refresh;
        if (this.renderQueued) return;
        this.renderQueued = true;
        const session = this.session;
        queueMicrotask(() => {
            if (!this.active || this.session !== session) return;
            this.renderQueued = false;
            const refreshPanel = this.refreshPanel;
            this.refreshPanel = false;
            try {
                this.switchAccount();
                if (this.ownMenu && !this.visible(this.ownMenu)) {
                    this.api.ContextMenu.close();
                    this.ownMenu = false;
                }
                this.renderToolbar();
                this.renderInline();
                this.finishJump();
                if (refreshPanel && this.panel) this.renderResults();
            } catch (error) {
                console.error(NAME, "Discord interface refresh failed", error);
            }
        });
    }

    currentChannel() {
        const id = this.selected?.getChannelId?.();
        if (!ID.test(id || "")) return "";
        const channel = this.channels?.getChannel?.(id);
        if (!channel) return "";
        return isDirect(channel) || ID.test(channel.guild_id ?? channel.guildId ?? "") ? id : "";
    }

    buttonTooltip(node, label, side = "bottom") {
        node.setAttribute("aria-label", label);
        const tooltip = this.api.UI.createTooltip?.(node, label, {side, style:"primary"});
        if (!tooltip) return null;
        tooltip.tooltipElement.classList.add("ml-button-tooltip");
        node.addEventListener("focus", () => { if (node.matches(":focus-visible")) tooltip.show(); });
        node.addEventListener("blur", () => tooltip.hide());
        node.addEventListener("click", () => tooltip.hide(), {capture:true});
        node.addEventListener("contextmenu", () => tooltip.hide());
        node.addEventListener("keydown", event => { if (event.key === "Escape") tooltip.hide(); });
        return tooltip;
    }

    renderToolbar() {
        const channel = this.currentChannel();
        const candidates = [...document.querySelectorAll('[class*="toolbar_"]')].filter(node =>
            node.getClientRects().length && (node.closest('section[class*="title_"],header,[class*="subtitleContainer_"]') ||
            node.querySelector('[class*="iconWrapper_"]') && node.closest('[class*="chat_"]')));
        const host = channel && candidates.find(node => node.closest('[class*="chat_"]')) ||
            channel && candidates.find(node => node.closest('section[class*="title_"]'));
        if (!host || !this.owner) {
            if (this.panel && (!channel || !this.owner)) this.closePanel(false);
            this.removeToolbar();
            return;
        }
        if (this.toolbar && this.toolbar.parentElement !== host) this.removeToolbar();
        if (!this.toolbar) {
            const icon = button("", () => {
                if (this.panel) this.closePanel();
                else this.openPanel();
            }, "ml-toolbar");
            icon.setAttribute("aria-controls", "ml-panel");
            icon.setAttribute("aria-expanded", String(Boolean(this.panel)));
            const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            svg.setAttribute("width", "24");
            svg.setAttribute("height", "24");
            svg.setAttribute("viewBox", "0 0 24 24");
            svg.setAttribute("aria-hidden", "true");
            const path = document.createElementNS(svg.namespaceURI, "path");
            path.setAttribute("d", "M4 5h16v12H9l-5 4V5Zm4 4h8m-8 4h5");
            path.setAttribute("fill", "none");
            path.setAttribute("stroke", "currentColor");
            path.setAttribute("stroke-width", "2");
            path.setAttribute("stroke-linecap", "round");
            path.setAttribute("stroke-linejoin", "round");
            svg.append(path);
            icon.append(svg);
            this.toolbar = icon;
            const search = host.querySelector('[class*="search_"]');
            const anchor = search && [...host.children].find(child => child.contains(search));
            host.insertBefore(icon, anchor || null);
            this.toolbarTooltip = this.buttonTooltip(icon, NAME);
        }
        if (this.panel) this.placePanel();
    }

    removeToolbar() {
        if (this.toolbarTooltip) {
            this.toolbarTooltip.hide();
            this.toolbarTooltip.observer?.disconnect();
            this.toolbarTooltip = null;
        }
        this.toolbar?.remove();
        this.toolbar = null;
    }

    resetPanelFilters() {
        Object.assign(this.panelState, {server:"", channel:"", search:"", user:"", from:"", to:"", type:"", limit:35});
    }

    openPanel() {
        if (!this.active || !this.toolbar?.isConnected || !this.owner) return;
        this.closePanel(false);
        const panel = element("aside", "ml-panel");
        panel.id = "ml-panel";
        panel.setAttribute("aria-label", NAME);
        const content = element("div", "ml-panel-content");
        const header = element("header", "ml-header");
        const close = button("×", () => this.closePanel(), "ml-close");
        this.buttonTooltip(close, "Close " + NAME, "left");
        const counter = element("span", "ml-counter");
        counter.setAttribute("aria-live", "polite");
        header.append(element("h2", "", NAME), counter, close);
        const scope = element("div", "ml-scope");
        const tabs = element("div", "ml-tabs");
        const tabButtons = [];
        for (const [key, label] of [["deleted","Deleted Messages"],["edited","Edited Messages"],["all","All Logs"]]) {
            const tab = button(label, () => {
                this.historyKey = "";
                this.panelState.tab = key;
                this.panelState.limit = 35;
                this.renderResults(true);
            }, "ml-tab");
            tabButtons.push({key, tab});
            tabs.append(tab);
        }
        const filters = element("div", "ml-filters");
        const setFilter = (key, val) => {
            const state = this.panelState;
            if (key === "server" && state.server !== val) state.channel = "";
            state[key] = val;
            this.historyKey = "";
            state.limit = 35;
            this.renderResults(true);
        };
        const pickers = {
            server:filterPicker("ml-filter-server", "Server or DMs", val => setFilter("server", val), "Search servers"),
            channel:filterPicker("ml-filter-channel", "Channel", val => setFilter("channel", val), "Search channels"),
            type:filterPicker("ml-filter-type", "Content type", val => setFilter("type", val))
        };
        filters.append(...Object.values(pickers).map(picker => picker.root));
        const field = (key, label, type) => {
            const wrap = element("label", "ml-field");
            const node = element("input");
            node.type = type;
            node.value = this.panelState[key];
            node.addEventListener(type === "date" ? "change" : "input", () => setFilter(key, node.value));
            wrap.append(element("span", "", label), node);
            filters.append(wrap);
            return node;
        };
        field("user", "User name or ID", "search").placeholder = "Any user";
        field("from", "From date", "date");
        field("to", "Through date", "date");
        const search = field("search", "Search logs", "search");
        search.placeholder = "Search messages, replies, and attachments";
        search.closest("label").classList.add("ml-wide");
        const results = element("div", "ml-results");
        results.tabIndex = 0;
        results.setAttribute("aria-label", "Log results");
        content.append(header, scope, tabs, filters, results);
        panel.append(content);
        const themeRoot = this.toolbar.closest(".theme-dark,.theme-light,.theme-darker,.theme-midnight") || document.body;
        const mount = themeRoot === document.documentElement ? document.body : themeRoot;
        mount.append(panel);
        this.panel = panel;
        this.panelParts = {pickers,counter,scope,tabButtons,results,cards:new Map()};
        this.toolbar.setAttribute("aria-expanded", "true");
        this.panelEvents = new AbortController();
        const eventOptions = {signal:this.panelEvents.signal};
        window.addEventListener("resize", () => this.placePanel(), eventOptions);
        document.addEventListener("pointerdown", event => {
            for (const picker of Object.values(pickers)) if (!picker.root.contains(event.target)) picker.close();
        }, eventOptions);
        document.addEventListener("keydown", event => {
            if (event.key === "Escape" && (panel.contains(document.activeElement) || document.activeElement === this.toolbar)) {
                event.stopPropagation();
                if (this.historyKey) {
                    this.historyKey = "";
                    this.renderResults(true);
                    results.focus();
                } else this.closePanel();
            }
        }, eventOptions);
        this.placePanel();
        this.renderResults(true);
        search.focus();
    }

    placePanel() {
        if (!this.panel || !this.toolbar?.isConnected) return;
        const top = Math.max(8, this.toolbar.getBoundingClientRect().bottom + 10) + "px";
        this.panel.style.top = top;
        this.panel.style.setProperty("--ml-panel-top", top);
    }

    closePanel(focus = true) {
        this.panelEvents?.abort();
        this.panelEvents = null;
        this.panel?.remove();
        this.panel = null;
        this.panelParts = null;
        this.panelLocation = null;
        this.historyKey = "";
        this.toolbar?.setAttribute("aria-expanded", "false");
        if (focus && this.toolbar?.isConnected) this.toolbar.focus();
    }

    renderScope(scope, selectedLocation) {
        const channel = this.currentChannel();
        const access = this.channelAccess(channel);
        if (!access || access.guild !== selectedLocation) {
            scope.hidden = true;
            delete scope.dataset.state;
            return;
        }
        const status = this.blocked(access) ? "blocked" :
            !this.inScope(access.guild, channel) ? "opt-in" :
            access.guild === DIRECT && !this.s.direct ? "dm-disabled" :
            this.s.deleted || this.s.edited ? "enabled" : "disabled";
        const name = this.channelLabel(channel);
        const signature = [channel, name, status].join("|");
        if (scope.dataset.state === signature) return;
        scope.dataset.state = signature;
        scope.hidden = false;
        const message = {
            blocked:`${name} is blocked in ${NAME} settings.`,
            "opt-in":"Logging is off in " + name + ".",
            enabled:"Logging is on in " + name + ".",
            "dm-disabled":"New DM logging is off in settings.",
            disabled:"Both logging switches are off in settings."
        }[status];
        const label = element("span", "", message);
        label.setAttribute("role", "status");
        scope.replaceChildren(label);
        if (status === "opt-in") scope.append(button("Enable in this channel", () => this.confirmOptIn(channel, access.guild), "ml-primary"));
    }

    confirmOptIn(channel, guild) {
        const owner = this.owner;
        const session = this.session;
        this.api.UI.showConfirmationModal("Enable logging in " + this.channelLabel(channel) + "?",
            "Enable this server and this channel only if you have permission to keep local message logs here. Other channels still require their own opt-in.", {
                confirmText:"Enable logging",
                onConfirm:() => {
                    if (!this.active || this.session !== session || this.owner !== owner) return;
                    const access = this.channelAccess(channel);
                    if (access?.guild !== guild || this.blocked(access)) return;
                    this.applySettings({...this.s, guilds:[...this.s.guilds, guild], channels:[...this.s.channels, channel]}, owner);
                }
            });
    }

    serverChoices(records, activeLocation) {
        const counts = new Map();
        for (const {guild} of records) counts.set(guild, (counts.get(guild) || 0) + 1);
        const catalog = this.guilds.getGuilds?.();
        const ids = new Set(Object.keys(catalog || {}).filter(id => ID.test(id)));
        if (!ids.size) {
            for (const id of list(this.sortedGuilds?.getFlattenedGuildIds?.())) if (ID.test(id)) ids.add(id);
            for (const id of counts.keys()) if (ID.test(id)) ids.add(id);
        }
        if (ID.test(activeLocation)) ids.add(activeLocation);
        const servers = [...ids].map(id => {
            const guild = catalog?.[id] || this.guilds.getGuild(id);
            if (!guild) return null;
            const label = guild.name || id;
            const initials = Array.from(label.trim().replace(/(\S)\S*\s*/g, "$1")).slice(0, 3).join("").toUpperCase();
            return {id, label, icon:this.guildIcon(id, guild), initials, count:counts.get(id) || 0};
        }).filter(Boolean).sort((a,b) => a.label.localeCompare(b.label));
        return [{id:DIRECT,label:"Direct Messages",initials:"DM",count:counts.get(DIRECT) || 0}, ...servers];
    }

    channelChoices(guild, records) {
        const choices = new Map();
        const add = (channel, server) => {
            if (choices.has(channel)) return;
            const name = this.channelLabel(channel, server);
            choices.set(channel, {id:channel, label:name});
        };
        if (guild) {
            const catalog = guild === DIRECT ? list(this.channels.getSortedPrivateChannels?.()) :
                Object.values(this.channels.getMutableGuildChannelsForGuild?.(guild) || {});
            for (const channel of catalog) {
                if (guild !== DIRECT && ![0,2,5,10,11,12,13].includes(channel?.type)) continue;
                if (this.channelAccess(channel?.id)?.guild === guild) add(channel.id, guild);
            }
        }
        for (const record of records) add(record.channel, guild);
        return [{id:"",label:guild && guild !== DIRECT ? "All channels" : "All conversations"},
            ...[...choices.values()].sort((a,b) => a.label.localeCompare(b.label))];
    }

    renderResults(reset = false) {
        if (!this.panelParts) return;
        const {pickers, counter, scope, tabButtons, results} = this.panelParts;
        const state = this.panelState;
        const available = [...this.logs.values()].filter(record => this.visible(record));
        const activeLocation = this.channelAccess(this.currentChannel())?.guild || "";
        const servers = this.serverChoices(available, activeLocation);
        if ((activeLocation && this.panelLocation !== activeLocation) || !servers.some(choice => choice.id === state.server)) {
            const preferred = servers.find(choice => choice.id === activeLocation) ||
                servers.find(choice => choice.id !== DIRECT) || servers[0];
            state.server = preferred.id;
            state.channel = "";
            state.limit = 35;
            this.historyKey = "";
            reset = true;
        }
        if (activeLocation) this.panelLocation = activeLocation;
        this.renderScope(scope, state.server);
        const scoped = available.filter(record => record.guild === state.server);
        const channels = this.channelChoices(state.server, scoped);
        if (!channels.some(choice => choice.id === state.channel)) state.channel = "";
        pickers.server.update(servers, state.server);
        pickers.channel.update(channels, state.channel);
        pickers.type.update([{id:"",label:"All content"}, ...TYPES.map(item => ({id:item,label:item}))], state.type);
        counter.title = "Logs in " + this.guildName(state.server);
        for (const {key, tab} of tabButtons) tab.setAttribute("aria-pressed", String(state.tab === key));
        const scroll = reset ? 0 : results.scrollTop;

        if (this.historyKey) {
            const record = this.logs.get(this.historyKey);
            if (record?.guild === state.server && record.history.length && this.visible(record)) {
                const back = button("← Back to logs", () => {
                    this.historyKey = "";
                    this.renderResults(true);
                    results.focus();
                });
                const children = [back, element("h3", "ml-history-title", "Edit history")];
                counter.textContent = (record.history.length + 1) + " versions";
                for (const [index, version] of [record.current, ...record.history.slice().reverse()].entries()) {
                    children.push(this.panelCard(record, version, {history:true, versionIndex:index}));
                }
                this.updatePanelRows(children, scroll);
                return;
            }
            this.historyKey = "";
        }

        const needle = state.search.trim().toLocaleLowerCase();
        const person = state.user.trim().toLocaleLowerCase();
        const from = state.from ? new Date(state.from + "T00:00:00").getTime() : -Infinity;
        const through = state.to ? new Date(state.to + "T00:00:00") : null;
        if (through) through.setDate(through.getDate() + 1);
        const matching = scoped.filter(record => {
            if (state.channel && state.channel !== record.channel ||
                state.tab === "deleted" && !record.deleted || state.tab === "edited" && !record.history.length ||
                record.sent < from || through && record.sent >= through.getTime()) return false;
            if (person) {
                const author = this.loggedAuthor(record);
                if (![author.name, author.username, author.id].some(value => value?.toLocaleLowerCase().includes(person))) return false;
            }
            if (!state.type && !needle) return true;
            return [record.current, ...record.history].some(version => {
                if (state.type === MENTIONS_ME) {
                    if (!this.mentionsMe(record, version)) return false;
                } else if (state.type && !typeSet(version).has(state.type)) return false;
                if (!needle) return true;
                const values = [record.id, version.content, version.reply?.content, version.reply?.name,
                    ...Object.values(version.mentionNames || {}),
                    ...version.media.flatMap(item => [item.name, item.description]),
                    ...version.stickers.map(sticker => sticker.name),
                    ...version.embeds.flatMap(embed => [embed.title, embed.description, ...embed.fields.flat()])];
                return values.some(value => value?.toLocaleLowerCase().includes(needle));
            });
        }).sort((a,b) => b.changed - a.changed);
        counter.textContent = matching.length + (matching.length === 1 ? " log" : " logs");
        const children = matching.slice(0, state.limit).map(record => this.panelCard(record));
        if (!children.length) {
            const location = state.channel ? channels.find(choice => choice.id === state.channel)?.label :
                servers.find(choice => choice.id === state.server)?.label;
            const hasLogs = scoped.some(record => !state.channel || record.channel === state.channel);
            const message = hasLogs ? "No logs match these filters." : location ?
                "No logs in " + location + " yet." : "No logs to display yet.";
            children.push(element("p", "ml-empty", message));
        }
        if (matching.length > state.limit) children.push(button("Show more (" + (matching.length - state.limit) + ")", () => {
            state.limit += 35;
            this.renderResults();
        }));
        this.updatePanelRows(children, scroll);
    }

    panelCard(record, version = record.current, options = {}) {
        const {cards} = this.panelParts;
        const key = keyFor(record.channel, record.id) + (options.history ? "/history/" + options.versionIndex : "");
        const author = this.loggedAuthor(record);
        const style = [this.s.background, this.s.accent, this.s.media, this.guildName(record.guild),
            this.channelLabel(record.channel,record.guild), author.name, author.avatar, author.color,
            this.accessibility?.roleStyle].join("|");
        const cached = cards.get(key);
        if (cached?.record === record && cached.revision === record.revision && cached.style === style) return cached.node;
        const node = this.messageCard(record, version, {...options, author});
        cards.set(key, {record, revision:record.revision, style, node});
        return node;
    }

    updatePanelRows(children, scroll) {
        const {results,cards} = this.panelParts;
        const keep = new Set(children);
        for (const child of [...results.children]) if (!keep.has(child)) child.remove();
        let anchor = results.firstChild;
        for (const child of children) {
            if (child === anchor) anchor = anchor.nextSibling;
            else placeNode(results, child, anchor);
        }
        for (const [key, entry] of cards) if (!keep.has(entry.node)) cards.delete(key);
        if (results.scrollTop !== scroll) results.scrollTop = scroll;
    }

    guildName(guild) {
        if (guild === DIRECT) return "Direct Messages";
        return this.guilds.getGuild(guild)?.name || guild;
    }

    guildIcon(id, guild) {
        let icon = "";
        try { icon = discordMedia(guild?.getIconURL?.(32)); } catch {}
        if (icon || !/^(a_)?[a-f0-9]{32}$/i.test(guild?.icon || "")) return icon;
        return "https://cdn.discordapp.com/icons/" + id + "/" + guild.icon + ".webp?size=32";
    }

    channelName(channel) {
        return this.channels.getChannel(channel)?.name || channel;
    }

    messageAuthor(user, guild, saved) {
        const id = user?.id || saved?.id || "";
        if (!ID.test(id)) return {id:"", name:"Unknown user", username:"", avatar:"", color:""};
        const direct = guild === DIRECT;
        const member = direct ? null : this.members?.getMember?.(guild, id);
        const nick = direct ? this.relationships?.getNickname?.(id) : member?.nick || this.members?.getNick?.(guild, id);
        const username = safeText(user?.username || saved?.username, 120);
        const name = safeText(nick || saved?.name || user?.globalName || user?.global_name || username, 120) || "Unknown user";
        const color = hex(member?.colorString, "");
        let avatar = "";
        if (!direct && validAvatar.test(member?.avatar || "")) {
            const hash = member.avatar;
            avatar = "https://cdn.discordapp.com/guilds/" + guild + "/users/" + id + "/avatars/" +
                hash + (hash.startsWith("a_") ? ".gif" : ".png") + "?size=128";
        } else {
            let nativeAvatar = "";
            try { nativeAvatar = discordMedia(user?.getAvatarURL?.(direct ? undefined : guild, 128, true)); } catch {}
            const serverAvatar = nativeAvatar && new URL(nativeAvatar).pathname.startsWith("/guilds/" + guild + "/users/" + id + "/avatars/");
            avatar = serverAvatar ? nativeAvatar : discordMedia(saved?.avatar) || nativeAvatar;
        }
        const hash = user?.avatar;
        if (!avatar && validAvatar.test(hash || "")) {
            avatar = "https://cdn.discordapp.com/avatars/" + id + "/" + hash +
                (hash.startsWith("a_") ? ".gif" : ".png") + "?size=128";
        }
        if (!avatar) {
            const index = /^[1-9]\d{3}$/.test(user?.discriminator || "") ? Number(user.discriminator) % 5 : Number((BigInt(id) >> 22n) % 6n);
            avatar = "https://cdn.discordapp.com/embed/avatars/" + index + ".png";
        }
        return {id, name, username, avatar, color};
    }

    loggedAuthor(record) {
        const author = record.author;
        if (author.username !== undefined) return author;
        const user = this.users.getUser?.(author.id) || (author.id === this.owner ? this.users.getCurrentUser() : null);
        return this.messageAuthor(user, record.guild, author);
    }

    userMentionName(id, guild, supplied) {
        const user = this.users.getUser?.(id) || (id === this.owner ? this.users.getCurrentUser() : null);
        const nick = guild === DIRECT ? "" : this.members?.getNick?.(guild, id) || this.members?.getMember?.(guild, id)?.nick;
        return safeText(nick || supplied?.globalName || supplied?.global_name || supplied?.username ||
            user?.globalName || user?.global_name || user?.username, 120);
    }

    mentionSnapshot(message, guild) {
        const raw = list(message.mentions);
        const users = raw.map(user => typeof user === "string" ? user : user?.id).filter(id => ID.test(id || ""));
        const details = new Map(raw.filter(user => user && typeof user === "object").map(user => [user.id,user]));
        const names = {};
        const tokens = [...messageTokens(safeText(message.content))];
        for (const token of tokens) {
            if (token[4] !== "@" && token[4] !== "@!") continue;
            const id = token[5];
            if (names[id]) continue;
            const name = this.userMentionName(id, guild, details.get(id));
            if (name) names[id] = name;
            if (Object.keys(names).length >= 32) break;
        }
        let pingedMe = false;
        if (message.author?.id !== this.owner) {
            if (typeof message.mentioned === "boolean") pingedMe = message.mentioned;
            else if (Array.isArray(message.mentions) ? users.includes(this.owner) :
                tokens.some(token => (token[4] === "@" || token[4] === "@!") && token[5] === this.owner)) pingedMe = true;
            else if (guild !== DIRECT) pingedMe = this.matchesGroupMention(message, guild, users);
        }
        return Object.keys(names).length ? {pingedMe, mentionNames:names} : {pingedMe};
    }

    matchesGroupMention(message, guild, mentionUsers) {
        const mentionEveryone = (message.mentionEveryone ?? message.mention_everyone) === true;
        const mentionRoles = list(message.mentionRoles ?? message.mention_roles).filter(id => ID.test(id));
        if (!mentionEveryone && !mentionRoles.length) return false;
        if (this.mentionMatcher === undefined) this.mentionMatcher = this.nativeAction("mentionEveryone", "mentionUsers", "roles.includes");
        if (this.mentionMatcher) {
            try {
                const pings = this.mentionMatcher({userId:this.owner, channelId:message.channel_id ?? message.channelId,
                    mentionEveryone, mentionUsers, mentionRoles, mentionGames:[]});
                if (typeof pings === "boolean") return pings;
            } catch {}
        }
        if (mentionEveryone && !this.guildSettings?.isSuppressEveryoneEnabled?.(guild)) return true;
        const roles = list(this.members?.getMember?.(guild,this.owner)?.roles);
        return !this.guildSettings?.isSuppressRolesEnabled?.(guild) && mentionRoles.some(role => roles.includes(role));
    }

    mentionsMe(record, version) {
        if (record.author.id === this.owner) return false;
        if (typeof version.pingedMe === "boolean") return version.pingedMe;
        for (const token of messageTokens(version.content)) {
            if ((token[4] === "@" || token[4] === "@!") && token[5] === this.owner) return true;
        }
        return false;
    }

    renderMessageText(node, value, record, version) {
        let end = 0;
        for (const token of messageTokens(value)) {
            node.append(document.createTextNode(value.slice(end, token.index)));
            const prefix = token[4];
            const id = token[5];
            if (token[2]) {
                const url = this.emojiURL(token);
                const image = this.image(this.cached(record, url) || url, ":" + token[2] + ":", "ml-emoji");
                image.title = image.alt;
                image.addEventListener("error", () => image.replaceWith(document.createTextNode(image.alt)), {once:true});
                node.append(image);
            } else if (prefix === "@" || prefix === "@!") {
                const name = version.mentionNames?.[id] || this.userMentionName(id, record.guild) || "Unknown User";
                const mention = button("@" + name, () => this.openLoggedProfile(record, id), "ml-mention");
                mention.setAttribute("aria-label", "Open profile for " + name);
                node.append(mention);
            } else if (prefix === "@&") {
                const role = record.guild !== DIRECT && this.roles?.getRole?.(record.guild, id);
                node.append(element("span", "ml-mention", "@" + (safeText(role?.name, 120) || "Unknown Role")));
            } else if (prefix === "#") {
                const access = this.channelAccess(id);
                node.append(element("span", "ml-mention", access ? this.channelLabel(id, access.guild) : "#Unknown Channel"));
            } else {
                node.append(element("span", "ml-mention", "@" + token[7]));
            }
            end = token.index + token[0].length;
        }
        node.append(document.createTextNode(value.slice(end)));
    }

    channelLabel(id, guild) {
        const channel = this.channels.getChannel(id);
        if (guild !== DIRECT && !isDirect(channel)) return "#" + this.channelName(id);
        if (channel?.name) return channel.name;
        const recipients = list(channel?.getRecipientIds?.() ?? channel?.recipients).map(recipient => {
            const user = typeof recipient === "string" ? this.users.getUser?.(recipient) : recipient;
            if (!user || user.id === this.owner) return "";
            return user.globalName || user.global_name || user.username || "";
        }).filter(Boolean);
        return recipients.join(", ") || (channel?.type === 3 ? "Group DM" : "Direct Message");
    }

    image(url, alt, className) {
        const img = element("img", className);
        img.alt = alt;
        img.decoding = "async";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.src = url;
        img.addEventListener("error", () => img.hidden = true, {once:true});
        return img;
    }

    nativeAction(...markers) {
        try {
            const webpack = this.api.Webpack;
            const filter = webpack.Filters?.byStrings?.(...markers);
            const action = filter && webpack.getModule?.(filter, {searchExports:true});
            return typeof action === "function" ? action : null;
        } catch {
            return null;
        }
    }

    liveRecord(record) {
        if (!this.active) return null;
        const live = this.logs.get(keyFor(record.channel, record.id));
        return live && this.visible(live) ? live : null;
    }

    openLoggedProfile(record, userId = record.author.id) {
        const live = this.liveRecord(record);
        if (!live || !ID.test(userId)) return;
        try {
            const open = this.profileAction ||= this.nativeAction('type:"USER_PROFILE_MODAL_OPEN"');
            if (!open) throw new Error("Discord profile action unavailable");
            const result = open({
                userId, guildId:live.guild === DIRECT ? undefined : live.guild,
                sourceAnalyticsLocations:["username"]
            });
            void Promise.resolve(result).catch(() => this.toast("Couldn’t open this profile.", "error"));
        } catch {
            this.toast("Couldn’t open this profile.", "error");
        }
    }

    imageSource(record, item) {
        const live = this.liveRecord(record);
        if (!live || ![live.current, ...live.history].some(version =>
            version.media.some(media => media.url === item.url && media.name === item.name))) return "";
        const cached = this.cached(live, item.url);
        if (cached.startsWith("data:image/")) return cached;
        return item.mime.startsWith("image/") && MEDIA.test(item.mime) ? discordMedia(item.url) : "";
    }

    openImageViewer(record, item, image) {
        const src = this.imageSource(record, item);
        if (!src) return;
        try {
            const open = this.mediaViewer ||= this.nativeAction("hasMediaOptions", "shouldHideMediaOptions");
            if (!open) throw new Error("Discord media viewer unavailable");
            open({
                items:[{
                    type:"IMAGE", url:src, original:src, width:image?.naturalWidth || item.width || 640,
                    height:image?.naturalHeight || item.height || 480, alt:item.description || item.name
                }],
                shouldHideMediaOptions:src.startsWith("data:"),
                shouldRedactExplicitContent:true
            });
        } catch {
            this.toast("Couldn’t open this image in Discord’s viewer.", "error");
        }
    }

    async imageBlob(src, stillAllowed, maxBytes) {
        const remote = discordMedia(src);
        if ((!remote && !/^data:image\/[a-z]+;base64,/i.test(src)) || !stillAllowed()) throw new Error("Image unavailable");
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
        let reader;
        try {
            let response;
            try {
                response = await fetch(src, {credentials:"omit", redirect:"error", referrerPolicy:"no-referrer", signal});
            } catch (error) {
                if (!(error instanceof TypeError) || !remote || !stillAllowed() || signal.aborted || !this.api.Net?.fetch) throw error;
                response = await this.api.Net.fetch(remote, {redirect:"error", timeout:12000, signal});
            }
            const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "";
            if (!response.ok || response.redirected || !response.body || Number(response.headers.get("content-length")) > maxBytes ||
                !type.startsWith("image/") || !MEDIA.test(type)) throw new Error("Image unavailable");
            reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            while (stillAllowed()) {
                const {value, done} = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > maxBytes) throw new Error("Image too large");
                chunks.push(value);
            }
            if (!size || !stillAllowed()) throw new Error("Image unavailable");
            return new Blob(chunks, {type});
        } finally {
            controller.abort();
            if (reader) {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
            }
        }
    }

    async imagePNG(src, stillAllowed) {
        const blob = await this.imageBlob(src, stillAllowed, 32 * MB);
        const bitmap = await createImageBitmap(blob);
        try {
            if (!stillAllowed() || bitmap.width * bitmap.height > 36_000_000) throw new Error("Image unavailable");
            if (blob.type === "image/png") return blob;
            const canvas = element("canvas");
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            canvas.getContext("2d").drawImage(bitmap, 0, 0);
            const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
            if (!png || !stillAllowed()) throw new Error("Image unavailable");
            return png;
        } finally {
            bitmap.close();
        }
    }

    async copyImage(record, item) {
        const src = this.imageSource(record, item);
        if (!src) return;
        const session = this.session;
        const owner = this.owner;
        const stillAllowed = () => this.session === session && this.owner === owner && this.imageSource(record, item) === src;
        try {
            const clipboard = globalThis.DiscordNative?.clipboard;
            if (typeof clipboard?.copyImage === "function") {
                const png = await this.imagePNG(src, stillAllowed);
                const [bytes, preview] = await Promise.all([png.arrayBuffer(), new Promise((resolve, reject) => {
                    const file = new FileReader();
                    file.onload = () => resolve(file.result);
                    file.onerror = () => reject(file.error);
                    file.readAsDataURL(png);
                })]);
                if (!stillAllowed()) return;
                await clipboard.copyImage(bytes, preview);
            } else {
                const png = this.imagePNG(src, stillAllowed);
                void png.catch(() => {});
                await navigator.clipboard.write([new ClipboardItem({"image/png":png})]);
            }
            if (stillAllowed()) this.toast("Image copied to clipboard.", "success");
        } catch {
            if (stillAllowed()) this.toast("Couldn’t copy this image.", "error");
        }
    }

    imageFilename(item, type) {
        let name = item.name;
        if (!name || ["Attachment","Embedded media"].includes(name)) {
            try { name = decodeURIComponent(new URL(item.url).pathname.split("/").at(-1)); } catch {}
        }
        let stem = safeText(name, 140).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\.[a-z\d]{1,8}$/i, "")
            .replace(/^[\s.]+|[\s.]+$/g, "") || "image";
        if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = "_" + stem;
        const existing = safeText(name, 160).match(/\.([a-z\d]{1,8})$/i)?.[1].toLowerCase();
        const extension = MIME_EXT[existing] === type ? existing :
            Object.keys(MIME_EXT).find(ext => MIME_EXT[ext] === type) || "img";
        return stem + "." + extension;
    }

    async writeImageFile(path, bytes) {
        const fs = require("fs");
        if (fs.promises?.writeFile) await fs.promises.writeFile(path, bytes);
        else fs.writeFileSync(path, bytes);
    }

    async downloadImage(record, item) {
        const src = this.imageSource(record, item);
        if (!src) return;
        const session = this.session;
        const owner = this.owner;
        const stillAllowed = () => this.session === session && this.owner === owner && this.imageSource(record, item) === src;
        try {
            const image = await this.imageBlob(src, stillAllowed, 64 * MB);
            if (!stillAllowed()) return;
            const filename = this.imageFilename(item, image.type);
            const destination = await this.api.UI.openDialog({mode:"save",title:"Download image",defaultPath:filename,
                filters:[{name:"Image",extensions:[filename.split(".").at(-1)]}],showOverwriteConfirmation:true});
            if (destination?.cancelled || destination?.canceled || typeof destination?.filePath !== "string" ||
                !destination.filePath || !stillAllowed()) return;
            const bytes = new Uint8Array(await image.arrayBuffer());
            if (!stillAllowed()) return;
            await this.writeImageFile(destination.filePath, bytes);
            if (stillAllowed()) this.toast("Image downloaded.", "success");
        } catch {
            if (stillAllowed()) this.toast("Couldn’t download this image. The attachment may have expired.", "error");
        }
    }

    imageMenuItems(record, item, preview, suffix = "") {
        return [
            {id:"ml-open-image" + suffix,label:"Open in Media Viewer",action:() => this.openImageViewer(record,item,preview)},
            {id:"ml-copy-image" + suffix,label:"Copy Image",action:() => void this.copyImage(record,item)},
            {id:"ml-download-image" + suffix,label:"Download Image…",action:() => void this.downloadImage(record,item)}
        ];
    }

    messageCard(record, version = record.current, options = {}) {
        const card = element(options.inline ? "li" : "article", options.inline ? "ml-card ml-inline" : "ml-card");
        const author = options.author || this.loggedAuthor(record);
        const badge = options.history ?
            options.versionIndex ? "Previous version" : record.deleted ? "Deleted version" : "Current version" :
            record.deleted ? "Deleted" : "Edited";
        if (record.deleted && !options.history) {
            card.classList.add("ml-deleted");
            card.style.setProperty("--ml-deleted-bg", this.s.background);
            card.style.setProperty("--ml-deleted-accent", this.s.accent);
        }
        card.addEventListener("contextmenu", event => this.openMenu(event, record,this.menuItems(record,version)));
        const header = element("div", "ml-card-head");
        const profileLabel = "Open profile for " + author.name;
        const canOpenProfile = ID.test(author.id);
        const avatarUrl = discordMedia(author.avatar);
        if (avatarUrl) {
            const avatar = this.image(avatarUrl, "", "ml-avatar");
            if (canOpenProfile) {
                const avatarButton = button("", () => this.openLoggedProfile(record), "ml-avatar-button");
                avatarButton.setAttribute("aria-label", profileLabel);
                avatarButton.append(avatar);
                header.append(avatarButton);
            } else header.append(avatar);
        }
        const identity = element("div", "ml-identity");
        const byline = element("div", "ml-byline");
        const timestamp = options.history ? version.at || record.sent : record.sent;
        const time = element("time", "", date.format(timestamp));
        time.dateTime = new Date(timestamp).toISOString();
        time.title = options.history ? "Version timestamp" :
            (record.deleted ? "Deleted " : "Edited ") + date.format(record.changed);
        const name = canOpenProfile ? button(author.name, () => this.openLoggedProfile(record), "ml-author-button") :
            element("strong", "ml-author-name", author.name);
        if (canOpenProfile) name.setAttribute("aria-label", profileLabel);
        byline.append(name);
        const roleStyle = this.accessibility?.roleStyle;
        const roleColor = hex(author.color, "");
        if (roleColor && roleStyle === "dot") {
            const dot = element("span", "ml-role-dot");
            dot.setAttribute("aria-hidden", "true");
            dot.style.backgroundColor = roleColor;
            byline.append(dot);
        } else if (roleColor && roleStyle !== "hidden") {
            name.style.color = roleColor;
        }
        byline.append(time, element("span", "ml-badge", badge));
        if (options.outsideLoadedChat) byline.append(element("span", "ml-badge ml-local-placement", "Outside loaded chat"));
        if (this.mentionsMe(record, version) || (!options.history &&
            record.history.some(previous => this.mentionsMe(record, previous)))) {
            byline.append(element("span", "ml-badge ml-ping-badge", "Mentioned you"));
        }
        identity.append(byline);
        if (!options.inline && !options.history) {
            const location = element("div", "ml-location");
            const guild = record.guild === DIRECT ? null : this.guilds.getGuild(record.guild);
            const icon = this.guildIcon(record.guild, guild);
            if (icon) location.append(this.image(icon, "", "ml-server-icon"));
            location.append(document.createTextNode(this.guildName(record.guild) + " / " + this.channelLabel(record.channel, record.guild)));
            identity.append(location);
        }
        header.append(identity);
        const more = button("⋯", event => this.openMenu(event, record,this.menuItems(record,version)), "ml-more");
        this.buttonTooltip(more, "Message log actions", "left");
        header.append(more);
        const body = element("div", "ml-card-body");
        card.append(header, body);
        if (version.reply) {
            const reply = element("div", "ml-reply");
            const snippet = element("span", "ml-reply-preview");
            this.renderMessageText(snippet, version.reply.content, record, version);
            reply.append(element("strong", "", version.reply.name), snippet);
            body.append(reply);
        }
        if (version.content) {
            const message = element("div", "ml-text");
            this.renderMessageText(message, version.content, record, version);
            body.append(message);
        }
        for (const embed of version.embeds) {
            if (!embed.title && !embed.description && !embed.fields.length) continue;
            const preview = element("div", "ml-embed");
            if (embed.title) preview.append(element("strong", "", embed.title));
            if (embed.description) preview.append(element("div", "ml-text", embed.description));
            for (const [name, value] of embed.fields) {
                preview.append(element("strong", "", name), element("div", "ml-text", value));
            }
            body.append(preview);
        }
        for (const sticker of version.stickers) {
            if (!sticker.url) {
                body.append(element("div", "ml-file", "Sticker · " + sticker.name));
                continue;
            }
            const stickerBox = element("div", "ml-sticker");
            const image = this.image(this.cached(record, sticker.url) || sticker.url, sticker.name);
            image.addEventListener("error", () => stickerBox.append(element("span", "", "Sticker unavailable · " + sticker.name)), {once:true});
            stickerBox.append(image);
            body.append(stickerBox);
        }
        for (const [index, item] of version.media.entries()) {
            if (item.url && version.media.findIndex(other => other.url === item.url) !== index) continue;
            body.append(this.mediaNode(record, item));
        }
        if (!options.history && record.history.length) {
            const edits = record.history.length;
            body.append(button("View " + edits + (edits === 1 ? " previous version" : " previous versions"),
                () => this.showHistory(record), "ml-link"));
        }
        return card;
    }

    cached(record, url) {
        const data = this.s.media && record.cache?.[url];
        return typeof data === "string" && /^data:(?:image\/(?:png|jpeg|gif|webp|avif)|video\/(?:mp4|webm|quicktime)|audio\/(?:mpeg|ogg|wav|mp4|webm)|application\/octet-stream);base64,/.test(data) ? data : "";
    }

    mediaNode(record, item) {
        const container = element("div", "ml-media");
        const cached = this.cached(record, item.url);
        const src = cached || discordMedia(item.url);
        let imageActions = null;
        const fallback = () => {
            container.replaceChildren(element("span", "ml-file", item.name + (src ? " · Preview unavailable" : " · Unavailable")));
            if (cached) {
                const link = element("a", "ml-download", "Download cached file");
                link.href = cached;
                link.download = item.name;
                container.append(link);
            } else if (src && item.origin === "attachment") {
                const link = element("a", "ml-download", "Open Discord attachment");
                link.href = src;
                link.target = "_blank";
                link.rel = "noreferrer noopener";
                container.append(link);
            }
            if (imageActions) container.append(imageActions);
        };
        const show = () => {
            const mime = cached && !cached.startsWith("data:application/") ? cached.slice(5, cached.indexOf(";")) : item.mime;
            if (!src || !MEDIA.test(mime) || cached.startsWith("data:application/")) { fallback(); return; }
            if (mime.startsWith("image/")) {
                const image = this.image(src, item.description || item.name, "ml-image");
                const preview = button("", () => this.openImageViewer(record, item, image), "ml-image-button");
                preview.setAttribute("aria-label", "Open image in Discord: " + (item.description || item.name));
                preview.addEventListener("contextmenu", event => {
                    if (!this.imageSource(record, item)) return;
                    this.openMenu(event, record, [
                        ...this.imageMenuItems(record,item,image),
                        {type:"separator"},
                        ...this.menuItems(record,null)
                    ]);
                });
                imageActions = element("div", "ml-media-actions");
                imageActions.append(
                    button("Copy Image", () => void this.copyImage(record,item), "ml-link"),
                    button("Download Image", () => void this.downloadImage(record,item), "ml-link")
                );
                preview.append(image);
                this.reserveMediaSize(image, item);
                image.addEventListener("load", () => {
                    if (!this.active || !image.isConnected || !item.url || !image.naturalWidth || !image.naturalHeight ||
                        this.mediaDimensions.has(item.url)) return;
                    if (this.mediaDimensions.size >= 256) this.mediaDimensions.delete(this.mediaDimensions.keys().next().value);
                    this.mediaDimensions.set(item.url, {width:image.naturalWidth, height:image.naturalHeight});
                }, {once:true});
                image.addEventListener("error", fallback, {once:true});
                container.replaceChildren(preview,imageActions);
                return;
            }
            const player = element(mime.startsWith("video/") ? "video" : "audio", "ml-player");
            player.controls = true;
            player.preload = "none";
            player.setAttribute("aria-label", item.name);
            player.src = src;
            if (mime.startsWith("video/")) this.reserveMediaSize(player, item);
            player.addEventListener("error", fallback, {once:true});
            container.replaceChildren(player);
        };
        if (item.spoiler) container.append(button("Reveal spoiler attachment", show));
        else show();
        return container;
    }

    reserveMediaSize(player, item) {
        const size = item.width && item.height ? item : this.mediaDimensions.get(item.url);
        if (!size) return;
        player.style.width = Math.min(size.width, size.width * 260 / size.height) + "px";
        player.style.aspectRatio = size.width + " / " + size.height;
    }

    chatTimeline(channel) {
        const chat = '[class*="chatContent_"],[class*="chat_"],[class*="messagesWrapper_"]';
        const previews = '[class*="searchResultsWrap_"],[class*="recentMentionsPopout_"],[class*="inbox_"]';
        const candidates = new Set(document.querySelectorAll(CHAT_LIST));
        for (const marker of document.querySelectorAll('[id^="chat-messages-' + channel + '-"],' +
            '[data-list-item-id^="chat-messages___chat-messages-' + channel + '-"],' +
            '[data-list-item-id^="chat-messages___' + channel + '-"]')) {
            const row = marker.closest('li,[role="listitem"]') || marker;
            const list = row.closest(CHAT_LIST) || row.parentElement;
            if (list) candidates.add(list);
        }
        if (this.timeline?.channel === channel && this.timeline.host.isConnected) candidates.add(this.timeline.host);

        let fallback = null;
        for (const host of candidates) {
            if (!host.getClientRects().length || host.closest(previews) ||
                (!host.matches('[data-list-id="chat-messages"]') && !host.closest(chat))) continue;
            const rows = new Map();
            let foreign = false;
            let qualified = false;
            for (const marker of host.querySelectorAll(CHAT_ROW)) {
                const otherList = marker.closest(CHAT_LIST);
                if (otherList && otherList !== host) continue;
                const node = marker.closest('li,[role="listitem"]') || marker;
                if (!host.contains(node) || node === host) continue;
                const rowIdentity = chatRowIdentity(node);
                const markerIdentity = node === marker ? rowIdentity : chatRowIdentity(marker);
                const identity = rowIdentity?.room ? rowIdentity : markerIdentity?.room ? markerIdentity : rowIdentity || markerIdentity;
                if (!identity) continue;
                if (identity.room && identity.room !== channel) { foreign = true; break; }
                qualified ||= identity.room === channel;
                rows.set(identity.id, {node, id:identity.id, order:BigInt(identity.id)});
            }
            if (foreign || (!qualified && !host.matches('[data-list-id="chat-messages"]') && this.timeline?.host !== host)) continue;
            const timeline = {host, channel, rows};
            if (qualified) return timeline;
            if (rows.size && this.timeline?.host === host && this.timeline.channel !== channel) continue;
            fallback ||= timeline;
        }
        return fallback;
    }

    historyPage(channel) {
        const page = this.messages.getMessages?.(channel);
        const loaded = Array.isArray(page?._array) ? page._array : null;
        const ready = page?.ready ?? this.messages.isReady?.(channel);
        const loading = ready === false || page?.loadingMore || this.messages.isLoadingMessages?.(channel);
        const older = page?.hasMoreBefore !== false;
        const newer = page?.hasMoreAfter ?? (this.messages.hasPresent?.(channel) === false);
        const empty = ready === true && page?.hasFetched === true && !page.error && loaded?.length === 0;
        return {ready,loading,older,newer,empty,first:loaded?.[0],last:loaded?.at(-1)};
    }

    renderInline() {
        const channel = this.currentChannel();
        if (this.pinnedJumpKey && !this.pinnedJumpKey.startsWith(channel + "/")) this.pinnedJumpKey = null;
        const access = this.allowed(channel);
        if (!access) { this.clearInline(); return; }
        const timeline = this.chatTimeline(channel);
        if (!timeline) { this.clearInline(); return; }
        const {host, rows} = timeline;
        const native = [...rows.values()];
        const previous = this.timeline;
        this.timeline = timeline;
        if (!this.logs.size && !this.inline.size && !this.editInline.size) return;
        const records = [...this.logs.values()].filter(record => record.channel === channel && record.guild === access.guild);
        const first = native[0]?.order;
        const last = native.at(-1)?.order;
        const page = this.historyPage(channel);
        const compare = (a,b) => a.id.length - b.id.length || a.id.localeCompare(b.id);
        const atStart = !page.older && (!page.first || (native[0] && compare(page.first, native[0]) >= 0));
        const atEnd = !page.newer &&
            !host.closest('[class*="messagesWrapper_"]')?.querySelector('[class*="jumpToPresentBar_"]') &&
            (!page.last || (native.at(-1) && compare(page.last, native.at(-1)) <= 0));
        const empty = !page.loading && page.empty && atStart && atEnd;
        const stableStart = previous?.host === host && previous.channel === channel &&
            previous.rows.values().next().value?.node === native[0]?.node;
        const restoreScroll = stableStart && !page.loading && !this.pendingJump &&
            (records.length || this.inline.size || this.editInline.size) ? this.captureScroll(host, native, atEnd) : null;
        let changed = this.renderInlineEdits(rows, records);
        const eligible = records.filter(record => {
            const id = BigInt(record.id);
            if (!record.deleted || rows.has(record.id)) return false;
            if (first === undefined) return empty;
            // Keep Discord's pagination edges free of local rows.
            return (id >= first || (atStart && snowTime(native[0].id) - snowTime(record.id) < DAY)) &&
                (id <= last || atEnd);
        }).sort(compare).slice(-75);
        const jumpRecord = this.logs.get(this.pendingJump?.key || this.pinnedJumpKey);
        const hasJumpSpace = empty || native.length > 1 || (native.length === 1 && (atStart || atEnd));
        const outsideLoadedChat = hasJumpSpace && jumpRecord?.deleted && jumpRecord.channel === channel &&
            jumpRecord.guild === access.guild && !rows.has(jumpRecord.id) && !eligible.includes(jumpRecord);
        if (outsideLoadedChat) {
            eligible.push(jumpRecord);
            eligible.sort(compare);
        }
        const wanted = new Set(eligible.map(record => record.id));
        for (const [id, entry] of this.inline) {
            if (!wanted.has(id) || entry.host !== host || entry.channel !== channel) {
                entry.node.remove();
                this.inline.delete(id);
                changed = true;
            }
        }
        let index = native.length - 1;
        const lastNode = native.at(-1)?.node;
        let parent = lastNode?.parentNode || host;
        let next = lastNode?.nextSibling || null;
        while (next?.classList?.contains("ml-inline")) next = next.nextSibling;
        for (const record of eligible.reverse()) {
            const locallyPlaced = record === jumpRecord && Boolean(outsideLoadedChat);
            let id = BigInt(record.id);
            if (locallyPlaced && first !== undefined) {
                if (id < first && !atStart) id = first;
                if (id > last && !atEnd) id = last - 1n;
            }
            while (index >= 0 && native[index].order > id) {
                next = native[index--].node;
                parent = next.parentNode;
            }
            const author = this.loggedAuthor(record);
            const signature = [record.revision,this.s.background,this.s.accent,this.s.media,locallyPlaced,
                author.name,author.avatar,author.color,this.accessibility?.roleStyle].join("|");
            let entry = this.inline.get(record.id);
            if (!entry || entry.signature !== signature) {
                entry?.node.remove();
                entry = {signature, node:this.messageCard(record, record.current,{inline:true,outsideLoadedChat:locallyPlaced,author}), host, channel};
                this.inline.set(record.id, entry);
            }
            if (entry.node.parentNode !== parent || entry.node.nextSibling !== next) {
                placeNode(parent, entry.node, next);
                changed = true;
            }
            next = entry.node;
        }
        if (changed) restoreScroll?.();
    }

    captureScroll(host, rows, liveEnd) {
        let scroller = host;
        while (scroller && scroller !== document.body && !/^(?:auto|scroll)$/.test(getComputedStyle(scroller).overflowY)) {
            scroller = scroller.parentElement;
        }
        if (!scroller || scroller === document.body || !scroller.clientHeight) return null;
        const originalTop = scroller.scrollTop;
        const atBottom = liveEnd && scroller.scrollHeight - scroller.clientHeight - originalTop <= 16;
        if (atBottom) return () => { scroller.scrollTop = scroller.scrollHeight; };
        const view = scroller.getBoundingClientRect();
        for (const {node} of rows) {
            const rect = node.getBoundingClientRect();
            if (rect.bottom <= view.top || rect.top >= view.bottom) continue;
            return () => {
                const delta = node.getBoundingClientRect().top - rect.top;
                if (node.isConnected && Math.abs(delta) >= 1) scroller.scrollTop += delta;
            };
        }
        return null;
    }

    renderInlineEdits(rows, records) {
        const wanted = new Set();
        let changed = false;
        for (const record of records) {
            const row = rows.get(record.id)?.node;
            if (!row || record.deleted || !record.history.length) continue;
            wanted.add(record.id);
            const content = row.querySelector('[id="message-content-' + record.id + '"]') ||
                row.querySelector('[id="message-accessories-' + record.id + '"]');
            const body = row.querySelector('[class*="contents_"]') || row;
            const parent = content?.parentNode || body;
            const anchor = content || null;
            const signature = [record.revision, this.s.media].join("|");
            let entry = this.editInline.get(record.id);
            if (!entry || entry.signature !== signature) {
                entry?.node.remove();
                const history = element("div", "ml-inline-history");
                history.setAttribute("role", "group");
                history.setAttribute("aria-label", "Previous message versions");
                const older = Math.max(0, record.history.length - 5);
                if (older) history.append(button("View " + older + " older " + (older === 1 ? "version" : "versions"),
                    () => this.showHistory(record), "ml-link"));
                for (const version of record.history.slice(-5)) {
                    const line = element("div", "ml-inline-version");
                    line.title = "Previous version · " + date.format(version.at || record.sent);
                    const text = version.content || version.media.map(item => item.name).join(", ") ||
                        version.stickers.map(sticker => sticker.name).join(", ") ||
                        version.embeds.map(embed => embed.title || embed.description).filter(Boolean).join(" · ") ||
                        "Previous version";
                    this.renderMessageText(line, text, record, version);
                    history.append(line);
                }
                entry = {signature, node:history};
                this.editInline.set(record.id, entry);
            }
            if (entry.node.parentNode !== parent || entry.node.nextSibling !== anchor) {
                placeNode(parent, entry.node, anchor);
                changed = true;
            }
        }
        for (const [id, entry] of this.editInline) {
            if (wanted.has(id)) continue;
            entry.node.remove();
            this.editInline.delete(id);
            changed = true;
        }
        return changed;
    }

    clearInline() {
        for (const {node} of this.inline.values()) node.remove();
        for (const {node} of this.editInline.values()) node.remove();
        this.inline.clear();
        this.editInline.clear();
        this.timeline = null;
    }

    patchMessageMenu(tree, props) {
        const menu = tree?.props?.children?.props?.navId === "message" ? tree.props.children : tree;
        if (!menu?.props) return;
        const message = props?.message ?? menu.props.message;
        const target = props?.target ?? menu.props.target;
        const row = target?.closest?.(CHAT_ROW);
        const identity = row && chatRowIdentity(row);
        const channel = message?.channel_id ?? message?.channelId ?? identity?.room ?? this.currentChannel();
        const record = this.logs.get(keyFor(channel, message?.id ?? identity?.id));
        if (!record || !this.visible(record)) return;
        const [group] = this.api.ContextMenu.buildMenuChildren([
            {type:"group", items:this.menuItems(record)}
        ]);
        const children = Array.isArray(menu.props.children) ? [...menu.props.children] : [menu.props.children];
        if (group) children.push(group);
        menu.props.children = children.filter(child => child != null);
    }

    openMenu(event, record, items) {
        if (!this.active || !this.visible(record)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = event.currentTarget;
        const rect = target.getBoundingClientRect();
        const at = event.type === "contextmenu" && (event.clientX || event.clientY) ? event : new MouseEvent("contextmenu", {
            view:window, bubbles:true, cancelable:true, clientX:rect.right, clientY:rect.bottom
        });
        const menuEvent = at === event ? event : {
            target, currentTarget:target, clientX:at.clientX, clientY:at.clientY,
            pageX:at.pageX, pageY:at.pageY, preventDefault:() => {}, stopPropagation:() => {}
        };
        this.ownMenu = record;
        this.api.ContextMenu.open(menuEvent, this.api.ContextMenu.buildMenu(items || this.menuItems(record)), {
            onClose:() => { this.ownMenu = false; }
        });
    }

    menuItems(record, version = record.current) {
        const owner = this.owner;
        const key = keyFor(record.channel, record.id);
        const direct = record.guild === DIRECT;
        const action = (label, run, props = {}) => ({
            label, id:"ml-" + label.toLowerCase().replaceAll(" ","-"), ...props,
            action:() => {
                const live = this.logs.get(key);
                if (!this.active || owner !== this.owner || !live || !this.visible(live)) return;
                try { run(live); } catch (error) {
                    console.error(NAME, error);
                    this.toast(`${NAME} could not complete that action.`, "error");
                }
            }
        });
        const items = [
            action("Copy Message", live => this.copy(live.current.content)),
            action("Copy Message ID", live => this.copy(live.id)),
            action("Jump to Message", live => this.jump(live)),
            action("View Edit History", live => this.showHistory(live), {disabled:!record.history.length}),
            {type:"separator"},
            ...(record.history.length ? [action("Clear Edit History", () => this.confirmClearHistory(key),
                {danger:true,color:"danger"})] : []),
            action("Delete Log", () => this.confirmClear("Delete this log?", item => keyFor(item.channel, item.id) === key), {danger:true,color:"danger"}),
            action(direct ? "Clear Conversation Logs" : "Clear Channel Logs", () => this.confirmClear(
                "Clear logs for " + this.channelLabel(record.channel, record.guild) + "?", item => item.channel === record.channel), {danger:true,color:"danger"}),
            action(direct ? "Clear All DM Logs" : "Clear Server Logs", () => this.confirmClear(
                "Clear logs for " + this.guildName(record.guild) + "?", item => item.guild === record.guild), {danger:true,color:"danger"})
        ];
        const images = [...new Map(list(version?.media).filter(item => !item.spoiler && this.imageSource(record,item))
            .map(item => [item.url,item])).values()];
        if (images.length === 1) items.unshift(...this.imageMenuItems(record,images[0]),{type:"separator"});
        else if (images.length > 1) items.unshift({
            id:"ml-image-actions",type:"submenu",label:"Images",
            items:images.map((item,index) => ({id:"ml-image-" + index,type:"submenu",label:item.name,
                items:this.imageMenuItems(record,item,undefined,"-" + index)}))
        },{type:"separator"});
        return items;
    }

    copy(value) {
        if (!value) { this.toast("This message has no text to copy."); return; }
        void navigator.clipboard.writeText(value).then(
            () => { if (this.active) this.toast("Copied to clipboard.", "success"); },
            () => { if (this.active) this.toast("Clipboard access failed.", "error"); });
    }

    resolveNavigation() {
        if (this.navigate) return this.navigate;
        try {
            const webpack = this.api.Webpack;
            const search = {searchExports:true};
            const marker = webpack.Filters?.byStrings?.("transitionTo - Transitioning to");
            const transition = marker && webpack.getModule?.(marker, search);
            if (typeof transition === "function") return this.navigate = transition;
            const router = webpack.getByKeys("transitionTo", "replaceWith", search);
            if (typeof router?.transitionTo === "function") return this.navigate = router.transitionTo.bind(router);
        } catch (error) {
            console.error(NAME, "Could not resolve Discord navigation", error);
        }
        return null;
    }

    resolveMessageJump() {
        if (this.jumpToNativeMessage) return this.jumpToNativeMessage;
        const webpack = this.api.Webpack;
        const search = {searchExports:true};
        const actions = webpack.getByKeys("jumpToMessage","fetchMessages",search) ||
            webpack.getByKeys("jumpToMessage",search);
        if (typeof actions?.jumpToMessage !== "function") return null;
        return this.jumpToNativeMessage = actions.jumpToMessage.bind(actions);
    }

    nativeJumpOptions(record) {
        return {channelId:record.channel,messageId:record.id,flash:true,jumpType:"INSTANT",
            onJumpComplete:() => this.schedule()};
    }

    jump(record) {
        if (!this.liveRecord(record)) return;
        this.cancelJump();
        const key = keyFor(record.channel,record.id);
        this.pinnedJumpKey = null;
        if (this.revealMessage(record)) {
            if (record.deleted) this.pinnedJumpKey = key;
            this.closePanel(false);
            return;
        }
        const sameChannel = this.currentChannel() === record.channel;
        const localOnly = sameChannel && record.deleted;
        const nativeJump = !record.deleted && sameChannel ? this.resolveMessageJump() : null;
        const navigate = localOnly || nativeJump ? null : this.resolveNavigation();
        if (!localOnly && !nativeJump && !navigate) {
            this.toast("Discord’s in-app navigation is unavailable.", "error");
            return;
        }
        const channelPath = "/channels/" + record.guild + "/" + record.channel;
        const pending = {key, retryAt:!record.deleted && !nativeJump ? Date.now() + 1200 : 0};
        this.pendingJump = pending;
        this.closePanel(false);
        this.jumpTimer = setTimeout(() => this.finishJump(true), 7000);
        if (pending.retryAt) this.jumpRetryTimer = setTimeout(() => this.finishJump(), 1250);
        const failed = error => {
            if (this.pendingJump !== pending) return;
            this.cancelJump();
            console.error(NAME, "Could not jump to message", error);
            this.toast("Discord couldn’t open the message.", "error");
        };
        try {
            if (!localOnly) {
                const result = nativeJump ? nativeJump(this.nativeJumpOptions(record)) :
                    navigate(record.deleted ? channelPath : channelPath + "/" + record.id);
                void Promise.resolve(result).catch(failed);
            }
            this.schedule();
        } catch (error) {
            failed(error);
        }
    }

    finishJump(expired = false) {
        if (!this.pendingJump) return;
        const record = this.logs.get(this.pendingJump.key);
        if (!record || !this.visible(record)) { this.cancelJump(); return; }
        if (this.revealMessage(record)) {
            if (record.deleted) this.pinnedJumpKey = this.pendingJump.key;
            this.cancelJump();
            return;
        }
        if (!expired) {
            if (this.pendingJump.retryAt && Date.now() >= this.pendingJump.retryAt &&
                this.currentChannel() === record.channel && !this.messages.isLoadingMessages?.(record.channel)) {
                this.pendingJump.retryAt = 0;
                try {
                    const jump = this.resolveMessageJump();
                    if (jump) void Promise.resolve(jump(this.nativeJumpOptions(record))).catch(() => {});
                } catch {}
            }
            return;
        }
        this.cancelJump();
        if (this.currentChannel() !== record.channel) this.toast("Discord couldn’t open the conversation.", "error");
        else if (record.deleted) this.toast(`The deleted log is outside the loaded chat. It’s still available in ${NAME}.`);
        else this.toast("Discord opened the conversation, but the message hasn’t loaded yet.");
    }

    cancelJump() {
        clearTimeout(this.jumpTimer);
        clearTimeout(this.jumpRetryTimer);
        this.jumpTimer = null;
        this.jumpRetryTimer = null;
        this.pendingJump = null;
    }

    revealMessage(record) {
        if (this.currentChannel() !== record.channel) return false;
        const local = this.inline.get(record.id);
        const row = record.deleted ? (local?.channel === record.channel ? local.node : null) :
            this.chatTimeline(record.channel)?.rows.get(record.id)?.node;
        if (!row?.isConnected) return false;
        row.scrollIntoView({block:"center", behavior:"instant"});
        this.clearJumpHighlight();
        this.jumpHighlight = row;
        row.classList.add("ml-jump-target");
        this.jumpHighlightTimer = setTimeout(() => this.clearJumpHighlight(), 1800);
        return true;
    }

    clearJumpHighlight() {
        clearTimeout(this.jumpHighlightTimer);
        this.jumpHighlightTimer = null;
        this.jumpHighlight?.classList.remove("ml-jump-target");
        this.jumpHighlight = null;
    }

    showHistory(record) {
        if (!this.visible(record) || !record.history.length) return;
        if (!this.panel) this.openPanel();
        if (!this.panel) { this.toast("Open a channel or DM to view edit history."); return; }
        const activeLocation = this.channelAccess(this.currentChannel())?.guild;
        if (activeLocation) this.panelLocation = activeLocation;
        if (record.guild !== this.panelState.server) {
            this.panelState.server = record.guild;
            this.panelState.channel = "";
        }
        this.historyKey = keyFor(record.channel, record.id);
        this.renderResults(true);
        this.panelParts.results.focus();
    }

    confirmClear(title, predicate) {
        const owner = this.owner;
        const session = this.session;
        this.api.UI.showConfirmationModal(title, "This permanently removes the matching local logs and their cached media.", {
            danger:true, confirmText:"Delete logs",
            onConfirm:() => {
                if (!this.active || this.session !== session || !owner || this.users.getCurrentUser()?.id !== owner || this.owner !== owner) return;
                const previous = this.logs;
                this.logs = new Map([...previous].filter(([,record]) => !predicate(record)));
                if (!this.save()) { this.logs = previous; return; }
                for (const key of previous.keys()) {
                    if (!this.logs.has(key)) this.remove(key);
                }
                this.schedule(true);
                this.toast("Local logs cleared.", "success");
            }
        });
    }

    confirmClearHistory(key) {
        const owner = this.owner;
        const session = this.session;
        this.api.UI.showConfirmationModal("Clear edit history?",
            "This permanently removes this message’s saved edits and the media cached only for those edits.", {
                danger:true, confirmText:"Clear edit history",
                onConfirm:() => {
                    const record = this.logs.get(key);
                    if (!this.active || this.session !== session || this.owner !== owner ||
                        !record?.history.length || !this.visible(record)) return;
                    if (record.deleted) {
                        const keep = this.mediaCandidates([record.current]);
                        const cache = Object.fromEntries(Object.entries(record.cache || {}).filter(([url]) => keep.has(url)));
                        const updated = {...record, history:[], cache, revision:record.revision + 1};
                        updated.size = this.recordSize(updated);
                        this.logs.set(key, updated);
                    } else this.logs.delete(key);
                    if (!this.save()) { this.logs.set(key, record); return; }
                    this.cancelMedia(key);
                    if (this.historyKey === key) this.historyKey = "";
                    this.schedule(true);
                    this.toast("Edit history cleared.", "success");
                }
            });
    }

    applySettings(source, owner) {
        if (!this.active || !owner || this.owner !== owner || this.users.getCurrentUser()?.id !== owner) return false;
        const oldSettings = this.s;
        const oldLogs = this.logs;
        this.logs = new Map([...oldLogs].map(([key,record]) => [key,{...record}]));
        this.s = settings(source);
        for (const [key,record] of this.logs) {
            const channel = this.channels.getChannel(record.channel) || {id:record.channel};
            const allowed = this.inScope(record.guild, record.channel) && !this.blocked({guild:record.guild, channel});
            if (!allowed) this.logs.delete(key);
            else if (!this.s.media && Object.keys(record.cache || {}).length) {
                record.cache = {};
                record.revision++;
                record.size = this.recordSize(record);
            }
        }
        this.prune();
        if (!this.save()) {
            this.s = oldSettings;
            this.logs = oldLogs;
            return false;
        }
        if (!this.s.media) this.abortMedia();
        else for (const key of oldLogs.keys()) {
            if (!this.logs.has(key)) this.remove(key);
        }
        this.schedule(true);
        this.toast(`${NAME} settings saved.`, "success");
        return true;
    }

    getSettingsPanel() {
        const plugin = this;
        const React = this.api.React;
        const h = React.createElement;
        const Switch = this.api.Components?.SwitchInput;
        function SettingsPanel() {
            const [owner] = React.useState(plugin.owner);
            const [draft, setDraft] = React.useState(() => Object.fromEntries(Object.entries(plugin.s)
                .map(([key,value]) => [key, Array.isArray(value) ? value.join("\n") : value])));
            const [notice, setNotice] = React.useState("");
            const ready = Boolean(plugin.active && owner && plugin.owner === owner);
            const selectedChannel = ready && draft.listedOnly ? plugin.currentChannel() : "";
            const selectedServer = selectedChannel && plugin.channelAccess(selectedChannel);
            const canAdd = Boolean(selectedServer && selectedServer.guild !== DIRECT);
            const update = (key, value) => setDraft(previous => ({...previous,[key]:value}));
            const check = (key, label) => h("div", {className:"ml-setting-toggle"},
                Switch ? h(React.Fragment, null, h("span", null, label),
                    h(Switch, {ariaLabel:label, value:draft[key], disabled:!ready, onChange:value => update(key,value)})) :
                    h("label", null, label, h("input", {type:"checkbox", role:"switch", checked:draft[key],
                        disabled:!ready, onChange:event => update(key,event.target.checked)})));
            const input = (key, label, type, props = {}) => h("label", {className:"ml-field"},
                h("span", null, label),
                h(type === "textarea" ? "textarea" : "input", {
                    ...props, ...(type === "textarea" ? {} : {type}), value:draft[key], disabled:!ready,
                    onChange:event => update(key,event.target.value)
                }));
            const section = (title, ...contents) => h("section", {className:"ml-settings-section"},
                h("h3", null, title), ...contents);
            const useChannel = () => {
                const id = plugin.currentChannel();
                const current = id && plugin.channels?.getChannel(id);
                const guild = current?.guild_id ?? current?.guildId;
                if (!ID.test(guild || "") || !ID.test(id || "")) {
                    setNotice("Open an authorized server channel, then return to settings.");
                    return;
                }
                setDraft(previous => ({
                    ...previous, guilds:ids(previous.guilds + " " + guild).join("\n"),
                    channels:ids(previous.channels + " " + id).join("\n")
                }));
                setNotice("Current server and channel added to the draft. Save to apply.");
            };
            const submit = event => {
                event.preventDefault();
                if (!ready) return;
                for (const key of ["guilds","channels","blockedGuilds","blockedChannels"]) {
                    if (draft[key].split(/[\s,]+/).some(id => id && !ID.test(id))) {
                        setNotice("Enter valid Discord IDs separated by commas, spaces, or new lines.");
                        return;
                    }
                }
                setNotice(plugin.applySettings(draft, owner) ? "Settings saved." : "Settings could not be saved for this account.");
            };
            const unavailable = plugin.startupError ? `${NAME} couldn’t start. ${plugin.startupError}` :
                !plugin.active ? `Enable ${NAME} to change its settings.` : "Discord hasn’t loaded the current account yet. Reopen these settings once it’s ready.";
            return h(React.Fragment, null,
                h("style", null, CONTROL_STYLES + SETTINGS_STYLES),
                h("form", {className:"ml-settings", onSubmit:submit},
                    !ready && h("p", {className:"ml-settings-alert", role:"status"}, unavailable),
                    section("Logging", h("div", {className:"ml-setting-toggles"},
                        check("deleted","Log deleted messages"), check("edited","Log edited messages"),
                        check("direct","Log direct messages and group DMs"),
                        check("media","Cache authorized Discord media"), check("notifications","Show notifications for new logs"))),
                    section("Where to log",
                        h("p", null, `By default, ${NAME} logs across accessible servers and DMs. Block any server or conversation you want to exclude. Blocking a location also removes its stored logs.`),
                        check("listedOnly","Only log listed server channels"),
                        draft.listedOnly && h("p", null, "Add both the server and channel IDs. The DM switch controls DMs separately."),
                        draft.listedOnly && h("div", {className:"ml-settings-actions"},
                            h("button", {type:"button", className:"ml-btn", disabled:!canAdd, onClick:useChannel}, "Add current server and channel"),
                            ready && !canAdd && h("p", null, "Open a server channel to use this shortcut.")),
                        h("div", {className:"ml-settings-grid"},
                            draft.listedOnly && input("guilds","Allowed server IDs","textarea",{rows:3, placeholder:"One ID per line"}),
                            draft.listedOnly && input("channels","Allowed server channel IDs","textarea",{rows:3, placeholder:"One ID per line"}),
                            input("blockedGuilds","Blocked server IDs","textarea",{rows:3, placeholder:"One ID per line"}),
                            input("blockedChannels","Blocked channel or DM IDs","textarea",{rows:3, placeholder:"One ID per line"}))),
                    section("Appearance and storage",
                        h("div", {className:"ml-settings-grid"},
                            input("background","Deleted message tint","color"),
                            input("accent","Deleted label accent","color"),
                            input("days","Expire logs after (days)","number",{required:true,min:0,max:365}),
                            input("capacity","Maximum log size (MiB)","number",{required:true,min:1,max:128})),
                        h("p", null, "Set expiration to 0 to retain logs until storage is full. Turning off media caching removes the local cache.")),
                    h("div", {className:"ml-settings-actions"},
                        h("button", {type:"submit", className:"ml-btn ml-primary", disabled:!ready}, "Save settings"),
                        h("button", {type:"button", className:"ml-btn ml-danger", disabled:!ready,
                            onClick:() => plugin.confirmClear(`Clear all ${NAME} logs?`, () => true)}, "Clear all logs"),
                        h("p", {role:"status"}, notice)),
                    h("p", {className:"ml-settings-credit"}, "Made by Rayan")));
        }
        return h(SettingsPanel);
    }
};

const STYLES = String.raw`
.ml-panel,.ml-card,.ml-toolbar{font-family:var(--font-primary,system-ui,sans-serif);color:var(--text-default,var(--text-normal,CanvasText));box-sizing:border-box}
.ml-panel *,.ml-card *{box-sizing:border-box}
.ml-toolbar.ml-btn{display:grid;place-items:center;background:transparent;width:32px;height:32px;padding:4px;margin:0 3px;flex:none}
.ml-toolbar[aria-expanded=true]{color:var(--interactive-active,var(--header-primary));background:var(--background-modifier-selected,rgba(127,127,127,.2))}
.bd-tooltip.ml-button-tooltip{--ml-tooltip-background:var(--background-surface-high,var(--background-floating,var(--background-base-low,Canvas)));--ml-tooltip-border:var(--border-subtle,rgba(127,127,127,.23));pointer-events:none;white-space:nowrap;border:1px solid var(--ml-tooltip-border);border-radius:10px;background:var(--ml-tooltip-background);color:var(--text-strong,var(--header-primary,CanvasText));font:600 16px/20px var(--font-primary,system-ui,sans-serif);box-shadow:var(--shadow-high,var(--elevation-high,0 4px 12px #0004))}
.ml-button-tooltip .bd-tooltip-content{padding:10px 12px}
.ml-button-tooltip .bd-tooltip-pointer{width:8px;height:8px;box-sizing:border-box;background:var(--ml-tooltip-background);border:0;border-top:1px solid var(--ml-tooltip-border);border-left:1px solid var(--ml-tooltip-border)}
.ml-button-tooltip.bd-tooltip-bottom .bd-tooltip-pointer{top:-5px;bottom:auto;margin-left:-4px;transform:rotate(45deg)}
.ml-button-tooltip.bd-tooltip-top .bd-tooltip-pointer{top:auto;bottom:-5px;margin-left:-4px;transform:rotate(225deg)}
.ml-button-tooltip.bd-tooltip-left .bd-tooltip-pointer{left:auto;right:-5px;margin-top:-4px;transform:rotate(135deg)}
.ml-button-tooltip.bd-tooltip-right .bd-tooltip-pointer{left:-5px;right:auto;margin-top:-4px;transform:rotate(315deg)}
.ml-panel{--ml-panel-limit:min(620px,max(160px,calc(100dvh - var(--ml-panel-top,72px) - 12px)));position:fixed;display:flex;flex-direction:column;right:12px;z-index:1000;width:min(520px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:var(--ml-panel-limit);min-width:min(300px,calc(100vw - 24px));min-height:min(250px,var(--ml-panel-limit));resize:both;overflow:hidden;direction:rtl;border-radius:12px;border:1px solid var(--border-subtle,var(--background-modifier-accent,#444));background:var(--background-surface-high,var(--background-floating,var(--background-secondary,Canvas)));box-shadow:var(--shadow-high,0 14px 32px #0004);animation:ml-enter .14s ease-out}
.ml-panel:has(.ml-picker-trigger[aria-expanded=true]){min-height:min(365px,var(--ml-panel-limit))}
@keyframes ml-enter{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}
.ml-panel-content{direction:ltr;display:flex;flex:1 1 auto;flex-direction:column;min-height:0;max-height:var(--ml-panel-limit);overflow:auto;container-type:inline-size}
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list){--ml-scroll-thumb:var(--scrollbar-thin-thumb,color-mix(in srgb,var(--text-subtle,var(--text-muted,GrayText)) 55%,transparent));scrollbar-width:auto;scrollbar-color:auto}
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list)::-webkit-scrollbar{width:8px;height:8px;background:transparent}
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list)::-webkit-scrollbar-track,
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list)::-webkit-scrollbar-corner{background:transparent}
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list)::-webkit-scrollbar-thumb{min-height:24px;border:2px solid transparent;border-radius:8px;background:var(--ml-scroll-thumb);background-clip:padding-box}
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list)::-webkit-scrollbar-thumb:hover{background-color:color-mix(in srgb,var(--ml-scroll-thumb) 72%,var(--text-subtle,var(--text-muted,GrayText)))}
.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list)::-webkit-scrollbar-button{display:none}
@supports not selector(::-webkit-scrollbar){.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list){scrollbar-width:thin;scrollbar-color:var(--ml-scroll-thumb) transparent}}
@media (forced-colors:active){.ml-panel :is(.ml-panel-content,.ml-results,.ml-picker-list){scrollbar-width:thin;scrollbar-color:ButtonText Canvas}}
.ml-header{display:flex;align-items:center;gap:8px;padding:9px 11px 6px}
.ml-header h2,.ml-history-title,.ml-settings h3{color:var(--text-strong,var(--header-primary,var(--text-default,CanvasText)));margin:0;font-weight:650}
.ml-header h2{font-size:17px}
.ml-counter{margin-left:auto;color:var(--text-muted,var(--text-subtle,GrayText));font-size:12px;white-space:nowrap}
.ml-scope:not([hidden]){display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:2px 11px 5px;color:var(--text-subtle,var(--text-muted,GrayText));font-size:12px}
.ml-scope .ml-btn{padding:5px 8px}
.ml-close.ml-btn,.ml-more.ml-btn{background:transparent;font-weight:700;line-height:1;font-size:19px;padding:3px 7px}
.ml-close.ml-btn:hover,.ml-more.ml-btn:hover{background:var(--background-modifier-hover,rgba(127,127,127,.12))}
.ml-tabs{display:flex;gap:3px;padding:0 10px;border-bottom:1px solid var(--border-subtle,var(--background-modifier-accent,#444))}
.ml-tab.ml-btn{background:transparent;border-radius:5px 5px 0 0;border-bottom:2px solid transparent;padding:6px 7px;font-size:clamp(11px,2.7vw,14px);white-space:normal}
.ml-tab.ml-btn[aria-pressed=true]{border-color:var(--brand-500,#5865f2);color:var(--text-strong,var(--header-primary,var(--text-default,CanvasText)))}
.ml-tab.ml-btn:hover{background:var(--background-modifier-hover,rgba(127,127,127,.12))}
.ml-filters{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px 7px;padding:7px 10px}
.ml-picker{position:relative}
.ml-picker-trigger.ml-btn{display:flex;align-items:center;justify-content:space-between;gap:7px;width:100%;min-width:0;min-height:29px;padding:4px 7px;border:1px solid var(--border-subtle,rgba(127,127,127,.25));background:var(--input-background,var(--background-base-lowest,var(--background-tertiary,Canvas)));text-align:start}
.ml-picker-trigger.ml-btn:hover:not(:disabled){background:var(--background-modifier-hover,rgba(127,127,127,.16))}
.ml-picker-trigger[aria-expanded=true]{border-color:var(--focus-primary,var(--brand-500,#5865f2))}
.ml-picker-value,.ml-picker-option.ml-btn{display:flex;align-items:center;gap:7px;min-width:0}
.ml-picker-value{overflow:hidden;flex:1}
.ml-picker-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ml-picker-chevron{flex:none;width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:translateY(-2px) rotate(45deg);margin-inline-end:2px}
.ml-picker-trigger[aria-expanded=true] .ml-picker-chevron{transform:translateY(2px) rotate(225deg)}
.ml-picker-popup:not([hidden]){position:absolute;inset-block-start:calc(100% + 4px);inset-inline-start:0;z-index:3;width:max(100%,min(235px,54vw));display:grid;gap:4px;padding:5px;border:1px solid var(--border-subtle,rgba(127,127,127,.28));border-radius:8px;background:var(--background-surface-high,var(--background-floating,var(--background-secondary,Canvas)));box-shadow:var(--shadow-high,0 10px 28px #0005);animation:ml-enter .12s ease-out}
.ml-picker:nth-child(3) .ml-picker-popup{inset-inline-start:auto;inset-inline-end:0}
.ml-picker-list{overflow-y:auto;max-height:clamp(65px,calc(var(--ml-panel-limit) - 185px),185px);overscroll-behavior:contain;padding:2px;outline:none}
.ml-picker-option.ml-btn{width:100%;min-height:32px;padding:5px 6px;background:transparent;text-align:start;box-shadow:none;font-weight:500}
.ml-picker-option.ml-btn:not(:last-child){margin-bottom:2px}
.ml-picker-option.ml-btn[aria-selected=true]{background:var(--background-modifier-selected,rgba(88,101,242,.22));font-weight:650}
.ml-picker-option.ml-btn:hover,.ml-picker-option.ml-btn:focus-visible{background:var(--background-modifier-hover,rgba(127,127,127,.19));outline-offset:-2px}
.ml-picker-icon{position:relative;flex:none;display:grid;place-items:center;width:20px;height:20px;border-radius:6px;overflow:hidden;background:var(--background-modifier-accent,rgba(127,127,127,.22));color:var(--text-default,var(--text-normal,CanvasText));font-size:9px;line-height:1;font-weight:650}
.ml-picker-icon img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.ml-picker-count{margin-inline-start:auto;color:var(--text-subtle,var(--text-muted,GrayText));font-size:11px;font-variant-numeric:tabular-nums}
.ml-picker-empty{padding:8px 6px;color:var(--text-subtle,var(--text-muted,GrayText))}
.ml-results{padding:0 9px 8px;overflow:auto;flex:1 1 auto;min-height:min(72px,24dvh)}
.ml-history-title{font-size:15px;margin:8px 0 5px}
.ml-empty{color:var(--text-muted,var(--text-subtle,GrayText));line-height:1.4;margin:5px 0;padding:8px;text-align:center}
.ml-card{list-style:none;display:block;border-radius:6px;margin:0 0 3px;padding:6px 7px;border:1px solid var(--border-subtle,rgba(127,127,127,.14));font-size:14px;overflow-wrap:anywhere}
.ml-card:not(.ml-deleted):hover{background:var(--background-modifier-hover,rgba(127,127,127,.07))}
.ml-card.ml-inline{position:relative;margin:2px 12px;padding:5px 9px;padding-inline-start:2px;border-radius:5px}
.ml-jump-target{outline:2px solid var(--focus-primary,var(--brand-500,#5865f2));outline-offset:-2px}
.ml-card.ml-deleted{background:color-mix(in srgb,var(--ml-deleted-bg) 7%,transparent);border-inline-start:3px solid var(--ml-deleted-accent)}
.ml-inline-history{margin:2px 0 4px;line-height:1.35;color:var(--text-muted,var(--text-subtle,GrayText))}
.ml-inline-version{white-space:pre-wrap;overflow-wrap:anywhere;opacity:.78}
.ml-card-head,.ml-byline,.ml-location{display:flex;align-items:center;gap:6px}
.ml-card-head{position:relative;align-items:flex-start;margin-bottom:2px}
.ml-card-body:empty{display:none}
.ml-card:has(.ml-avatar){min-height:40px}
.ml-card.ml-inline:has(.ml-avatar){min-height:52px}
.ml-card:has(.ml-avatar) :is(.ml-card-head,.ml-card-body){padding-inline-start:32px}
.ml-card.ml-inline:has(.ml-avatar) :is(.ml-card-head,.ml-card-body){padding-inline-start:56px}
.ml-card-head> :is(.ml-avatar,.ml-avatar-button){position:absolute;inset-inline-start:0;inset-block-start:0}
.ml-identity{flex:1;min-width:0}
.ml-byline{flex-wrap:wrap;row-gap:3px}
.ml-card strong{font-weight:650;color:var(--text-strong,var(--header-primary,var(--text-default,CanvasText)))}
.ml-avatar{display:block;height:26px;width:26px;border-radius:50%;flex:none}
.ml-inline .ml-avatar{height:40px;width:40px}
.ml-server-icon{height:13px;width:13px;border-radius:4px}
.ml-author-button.ml-btn,.ml-avatar-button.ml-btn,.ml-image-button.ml-btn{border:0;background:transparent;padding:0;text-align:start}
.ml-author-button.ml-btn{display:inline;min-width:0;color:var(--text-strong,var(--header-primary,var(--text-default,var(--text-normal,CanvasText))));font-weight:650;overflow-wrap:anywhere}
.ml-inline :is(.ml-author-button.ml-btn,.ml-author-name){font-size:1rem;font-weight:500;line-height:1.25}
.ml-role-dot{width:8px;height:8px;border-radius:50%;flex:none}
.ml-author-button.ml-btn:hover{text-decoration:underline}
.ml-avatar-button.ml-btn{flex:none;border-radius:50%}
.ml-avatar-button.ml-btn:hover{filter:brightness(1.12)}
.ml-image-button.ml-btn{display:block;max-width:100%;width:fit-content;border-radius:6px;cursor:zoom-in}
.ml-image-button.ml-btn:hover{outline:1px solid var(--border-subtle,rgba(127,127,127,.3))}
.ml-card time,.ml-location,.ml-file,.ml-reply{font-size:12px;color:var(--text-muted,var(--text-subtle,GrayText))}
.ml-location{margin-top:2px}
.ml-badge{font-size:11px;font-weight:650;border-radius:4px;padding:1px 4px;color:var(--text-default,var(--text-normal,CanvasText));background:var(--background-modifier-accent,rgba(127,127,127,.18))}
.ml-deleted .ml-badge{background:color-mix(in srgb,var(--ml-deleted-accent) 13%,transparent)}
.ml-card .ml-ping-badge,.ml-mention{color:var(--text-link,var(--brand-360,#8894ff));background:color-mix(in srgb,var(--brand-500,#5865f2) 17%,transparent)}
.ml-mention,.ml-mention.ml-btn{display:inline;padding:0 2px;border-radius:3px;font:inherit;font-weight:600;overflow-wrap:anywhere}
.ml-mention.ml-btn{color:var(--text-link,var(--brand-360,#8894ff));background:color-mix(in srgb,var(--brand-500,#5865f2) 17%,transparent)}
.ml-mention.ml-btn:hover{color:var(--text-strong,var(--text-default,CanvasText));background:color-mix(in srgb,var(--brand-500,#5865f2) 38%,transparent)}
.ml-text{white-space:pre-wrap;line-height:1.32;overflow-wrap:anywhere}
.ml-emoji{height:1.35em;width:1.35em;object-fit:contain;vertical-align:middle}
.ml-reply,.ml-embed{border-inline-start:2px solid var(--border-subtle,var(--background-modifier-accent,#555));padding:3px 6px;margin:2px 0}
.ml-reply-preview{margin-inline-start:6px}
.ml-embed{background:var(--background-secondary-alt,rgba(127,127,127,.07));border-radius:4px}
.ml-media,.ml-sticker{margin-top:3px}
.ml-media-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ml-image:not([hidden]),.ml-player{display:block;max-width:100%;max-height:260px;border-radius:6px}
.ml-image,.ml-player{object-fit:contain}
.ml-sticker img{max-width:112px;max-height:112px}
.ml-download,.ml-link.ml-btn{color:var(--text-link,#00a8fc);margin:5px;background:transparent;font-size:12px}
.ml-link.ml-btn{margin:2px 0 0;padding:3px 0}
.ml-link:hover{text-decoration:underline}
@media (max-width:430px){.ml-panel{right:8px;width:calc(100vw - 16px);max-width:calc(100vw - 16px)}.ml-header{padding-inline:10px}}
@container (max-width:410px){.ml-filters{grid-template-columns:repeat(2,minmax(0,1fr))}.ml-picker:nth-child(2) .ml-picker-popup{inset-inline-start:auto;inset-inline-end:0}.ml-picker:nth-child(3) .ml-picker-popup{inset-inline-start:0;inset-inline-end:auto}}
@media (prefers-reduced-motion:reduce){.ml-panel,.ml-btn,.ml-picker-popup{animation:none;transition:none}}
`;


const CONTROL_STYLES = String.raw`
.ml-btn{font:inherit;color:var(--interactive-normal,var(--text-default,var(--text-normal,CanvasText)));border:0;background:var(--background-modifier-hover,rgba(127,127,127,.12));border-radius:6px;cursor:pointer;padding:7px 10px;transition:background .12s,color .12s}
.ml-btn:hover{color:var(--interactive-hover,var(--header-primary,#fff));background:var(--background-modifier-active,rgba(127,127,127,.2))}
.ml-btn:focus-visible,.ml-panel :focus-visible,.ml-settings :focus-visible{outline:2px solid var(--focus-primary,#5865f2);outline-offset:2px}
.ml-btn:disabled{cursor:default;opacity:.5}
.ml-field{display:grid;align-content:start;gap:4px;min-width:0;font-size:12px;font-weight:600;color:var(--header-secondary,var(--text-muted,var(--text-subtle,GrayText)))}
.ml-wide{grid-column:1/-1}
.ml-field input,.ml-field select,.ml-field textarea{min-width:0;width:100%;margin:0;padding:6px 7px;font:inherit;font-weight:400;color:var(--text-default,var(--text-normal,CanvasText));color-scheme:inherit;background:var(--input-background,var(--background-base-lowest,var(--background-tertiary,Canvas)));border:1px solid var(--border-subtle,transparent);border-radius:5px}
.ml-field input[type=color]{width:58px;height:32px;padding:3px;cursor:pointer}
.ml-field textarea{resize:vertical}
.ml-primary.ml-btn{background:var(--brand-500,#5865f2);color:white}
.ml-danger.ml-btn{color:var(--text-danger,var(--status-danger,#ed4245))}
`;

const SETTINGS_STYLES = String.raw`
.ml-settings,.ml-settings *{box-sizing:border-box}
.ml-settings{display:grid;gap:16px;width:100%;max-width:760px;padding:0 0 16px;font:inherit;line-height:1.4;color:var(--text-default,var(--text-normal,CanvasText))}
.ml-settings-section{display:grid;gap:12px;min-width:0;padding:16px;border:1px solid var(--border-subtle,rgba(127,127,127,.25));border-radius:8px;background:var(--background-base-low,var(--background-secondary,rgba(127,127,127,.06)))}
.ml-settings-section h3{margin:0;font-size:16px;font-weight:650;color:var(--text-strong,var(--header-primary,CanvasText))}
.ml-settings p{margin:0;font-size:13px;color:var(--text-subtle,var(--header-secondary,GrayText))}
.ml-settings p.ml-settings-alert{padding:10px 12px;border-inline-start:3px solid var(--text-feedback-critical,var(--text-danger,#ed4245));border-radius:4px;background:var(--background-feedback-critical,rgba(237,66,69,.10));color:var(--text-strong,var(--header-primary,CanvasText))}
.ml-setting-toggles{display:grid}
.ml-setting-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px;padding:7px 0;font-size:14px}
.ml-setting-toggle+.ml-setting-toggle{border-top:1px solid var(--border-subtle,rgba(127,127,127,.20))}
.ml-setting-toggle>label{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;cursor:pointer}
.ml-setting-toggle input{accent-color:var(--brand-500,#5865f2)}
.ml-settings-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:12px 16px}
.ml-settings .ml-field{font-size:13px;gap:5px}
.ml-settings .ml-field textarea,.ml-settings .ml-field input:not([type=color]){padding:8px 10px;border-color:var(--border-subtle,rgba(127,127,127,.25))}
.ml-settings .ml-field textarea{min-height:74px;font-family:var(--font-code,monospace)}
.ml-settings-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px}
.ml-settings-actions button{min-height:32px;font-size:14px}
.ml-settings-actions [role=status]:empty{display:none}
.ml-settings .ml-settings-credit{padding:2px 0;font-size:12px}
@media (prefers-reduced-motion:reduce){.ml-settings .ml-btn{transition:none}}
`;
