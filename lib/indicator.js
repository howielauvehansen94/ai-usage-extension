import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    PROVIDERS,
    accessibleSummary,
    effectiveState,
    formatLastUpdated,
    formatResetCountdown,
    meterFraction,
    panelPercent,
    roundPercent,
    severityForPercent,
} from './usageModel.js';

// GNOME 48 renamed St.BoxLayout's vertical flag to orientation; GNOME 51
// removed vertical. Keep one helper for the supported layouts.
const VERTICAL_BOX = 'orientation' in St.BoxLayout.prototype
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

const FillLayout = GObject.registerClass(
class FillLayout extends Clutter.LayoutManager {
    _init() {
        super._init();
        this._fraction = 0;
    }

    setFraction(fraction) {
        if (fraction === this._fraction)
            return;
        this._fraction = fraction;
        this.layout_changed();
    }

    vfunc_get_preferred_width(_container, _forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(container, forWidth) {
        return container.get_first_child()?.get_preferred_height(forWidth) ?? [0, 0];
    }

    vfunc_allocate(container, box) {
        const fill = container.get_first_child();
        if (!fill)
            return;
        const fillBox = box.copy();
        fillBox.set_size(
            Math.round(this._fraction * box.get_width()),
            box.get_height(),
        );
        fill.allocate(fillBox);
    }
});

function label(text, styleClass, props = {}) {
    return new St.Label({text, style_class: styleClass, ...props});
}

function wrapLabel(actor) {
    actor.x_expand = true;
    actor.clutter_text.line_wrap = true;
    actor.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    actor.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return actor;
}

function groupWindows(windows) {
    const byGroup = new Map();
    for (const window of windows) {
        const key = window.group ?? '';
        let entry = byGroup.get(key);
        if (!entry) {
            entry = {group: window.group ?? null, windows: []};
            byGroup.set(key, entry);
        }
        entry.windows.push(window);
    }
    return byGroup.values();
}

export const UsageIndicator = GObject.registerClass(
class UsageIndicator extends PanelMenu.Button {
    _init(controller, {onOpenSettings = null, iconDir = ''} = {}) {
        super._init(0.5, _('AI Usage'));

        this._controller = controller;
        this._iconDir = iconDir;
        this._onOpenSettings = onOpenSettings;
        this._destroyed = false;
        this.menu.box.add_style_class_name('ai-usage-popup-menu');
        this._theme = 'dark';
        this._panelProviders = new Map();
        this._panelWarnings = new Map();
        this._menuOpenChangedId = 0;
        this._refreshClickedId = 0;
        this._settingsClickedId = 0;
        this._countdownTimerId = 0;
        this._colorSchemeId = 0;
        this._gtkThemeId = 0;

        this._interfaceSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        this._colorSchemeId = this._interfaceSettings.connect(
            'changed::color-scheme', () => this._themeChanged(),
        );
        this._gtkThemeId = this._interfaceSettings.connect(
            'changed::gtk-theme', () => this._themeChanged(),
        );

        this._buildPanel();
        this._buildMenu();
        this.update();
        this._startCountdownTimer();
    }

    _buildPanel() {
        const box = new St.BoxLayout({
            style_class: 'panel-status-menu-box ai-usage-panel',
            y_align: Clutter.ActorAlign.CENTER,
        });

        for (const provider of PROVIDERS) {
            const item = new St.BoxLayout({
                style_class: 'ai-usage-panel-item',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const iconFile = Gio.File.new_for_path(
                GLib.build_filenamev([this._iconDir, `${provider.id}.png`]));
            item.add_child(new St.Icon({
                gicon: new Gio.FileIcon({file: iconFile}),
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const warning = new St.Icon({
                icon_name: 'dialog-warning-symbolic',
                icon_size: 12,
                style_class: 'ai-usage-panel-warn',
                y_align: Clutter.ActorAlign.CENTER,
                visible: false,
            });
            item.add_child(warning);
            const percent = label('…', 'ai-usage-panel-percent ai-level-ok', {
                y_align: Clutter.ActorAlign.CENTER,
            });
            item.add_child(percent);
            box.add_child(item);
            this._panelProviders.set(provider.id, percent);
            this._panelWarnings.set(provider.id, warning);
        }
        this.add_child(box);
    }

    _buildMenu() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'ai-usage-menu-item',
        });
        this._popupRoot = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-root ai-usage-dark',
        });
        item.add_child(this._popupRoot);
        this.menu.addMenuItem(item);

        const header = new St.BoxLayout({style_class: 'ai-usage-header'});
        const titleBox = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-title-box',
            x_expand: true,
        });
        titleBox.add_child(label(_('AI usage'), 'ai-usage-title'));
        this._updatedLabel = label(_('Loading…'), 'ai-usage-updated');
        titleBox.add_child(this._updatedLabel);
        header.add_child(titleBox);

        this._refreshButton = new St.Button({
            style_class: 'ai-usage-icon-button',
            reactive: true,
            can_focus: true,
            child: new St.Icon({
                icon_name: 'view-refresh-symbolic',
                icon_size: 16,
                style_class: 'ai-usage-icon',
            }),
        });
        this._refreshButton.accessible_name = _('Refresh usage');
        this._refreshClickedId = this._refreshButton.connect('clicked', () => {
            if (!this._destroyed)
                void this._controller.refreshAll();
        });
        header.add_child(this._refreshButton);

        this._settingsButton = new St.Button({
            style_class: 'ai-usage-icon-button',
            reactive: true,
            can_focus: true,
            child: new St.Icon({
                icon_name: 'emblem-system-symbolic',
                icon_size: 16,
                style_class: 'ai-usage-icon',
            }),
        });
        this._settingsButton.accessible_name = _('Settings');
        this._settingsClickedId = this._settingsButton.connect('clicked', () => {
            if (this._destroyed || !this._onOpenSettings)
                return;
            this.menu.close();
            this._onOpenSettings();
        });
        header.add_child(this._settingsButton);
        this._popupRoot.add_child(header);

        this._sectionsBox = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-sections',
            x_expand: true,
        });
        this._popupRoot.add_child(this._sectionsBox);

        this._menuOpenChangedId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (!isOpen || this._destroyed)
                return;
            this._applyTheme();
            this._renderPopup();
        });
    }

    _startCountdownTimer() {
        this._countdownTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 30, () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                if (this.menu.isOpen)
                    this._renderPopup();
                return GLib.SOURCE_CONTINUE;
            },
        );
    }

    _themeChanged() {
        this._applyTheme();
        if (this.menu.isOpen)
            this._renderPopup();
    }

    _applyTheme() {
        if (this._destroyed || !this._popupRoot)
            return;
        let theme = this._theme;
        try {
            const scheme = this._interfaceSettings.get_string('color-scheme');
            if (scheme === 'prefer-light') {
                theme = 'light';
            } else if (scheme === 'prefer-dark') {
                theme = 'dark';
            } else {
                // GNOME's dark-style toggle uses 'default' when turning off.
                const gtkTheme = this._interfaceSettings
                    .get_string('gtk-theme').toLowerCase();
                if (gtkTheme.includes('dark')) {
                    theme = 'dark';
                } else if (gtkTheme.includes('light')) {
                    theme = 'light';
                } else if (this.menu.box.get_stage() !== null) {
                    // Follow the shell popup's own foreground brightness.
                    const {red, green, blue} = this.menu.box
                        .get_theme_node().get_foreground_color();
                    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
                    theme = luminance > 127 ? 'dark' : 'light';
                } else {
                    theme = 'light';
                }
            }
        } catch {
            theme = 'dark';
        }
        this._theme = theme;
        this._popupRoot.style_class = `ai-usage-root ai-usage-${theme}`;
    }

    update() {
        if (this._destroyed)
            return;
        this._applyTheme();
        this._renderPanel();
        this._renderPopup();
    }

    _renderPanel() {
        if (this._destroyed || !this._panelProviders.size)
            return;
        const now = Date.now();
        const states = this._controller.getStates();
        for (const state of states) {
            const percentLabel = this._panelProviders.get(state.id);
            if (!percentLabel)
                continue;
            const warning = this._panelWarnings.get(state.id);
            const percent = panelPercent(state.windows);
            const current = effectiveState(state, now);
            let text = '—';
            let level = 'ok';
            let showWarning = false;
            if (current === 'loading' || current === 'refreshing') {
                text = '…';
            } else if (percent !== null) {
                text = `${percent}%`;
                level = severityForPercent(percent);
            } else if (current === 'unauthenticated' || current === 'rate-limited' ||
                current === 'unavailable' || current === 'error') {
                showWarning = true;
            }
            percentLabel.text = text;
            percentLabel.style_class = `ai-usage-panel-percent ai-level-${level}`;
            if (warning)
                warning.visible = showWarning;
        }
        this.accessible_name = accessibleSummary(states, now);
    }

    _renderHeader(states, now) {
        const fetched = states
            .map(state => state.fetchedAt)
            .filter(value => Number.isFinite(value));
        const stale = states.some(state =>
            effectiveState(state, now) === 'stale');
        if (states.every(state => state.state === 'loading'))
            this._updatedLabel.text = _('Loading…');
        else if (states.some(state => state.refreshing))
            this._updatedLabel.text = _('Refreshing…');
        else if (fetched.length > 0) {
            const updated = formatLastUpdated(Math.min(...fetched), now);
            this._updatedLabel.text = stale ? `${updated} · ${_('stale')}` : updated;
        } else {
            this._updatedLabel.text = formatLastUpdated(null, now);
        }
        const refreshing = states.some(state => state.refreshing);
        this._refreshButton.style_class = refreshing
            ? 'ai-usage-icon-button ai-usage-icon-button-inactive'
            : 'ai-usage-icon-button';
    }

    _renderPopup() {
        if (this._destroyed || !this._sectionsBox)
            return;
        const now = Date.now();
        const states = this._controller.getStates();
        this._sectionsBox.destroy_all_children();
        for (const state of states)
            this._sectionsBox.add_child(this._buildProviderSection(state, now));
        this._renderHeader(states, now);
    }

    _buildProviderSection(state, now) {
        const section = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-section',
        });
        const header = new St.BoxLayout({style_class: 'ai-usage-section-header'});
        header.add_child(label(state.name, 'ai-usage-provider-name', {
            x_expand: true,
        }));
        const badge = this._badgeFor(state, now);
        if (badge) {
            header.add_child(label(badge.text,
                `ai-usage-badge ai-usage-badge-${badge.tone}`, {
                    y_align: Clutter.ActorAlign.CENTER,
                }));
        }
        section.add_child(header);

        const content = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-section-content',
        });
        section.add_child(content);

        const windows = Array.isArray(state.windows) ? state.windows : [];
        if (windows.length === 0 && state.state === 'loading') {
            content.add_child(this._buildSkeleton());
            content.add_child(this._buildSkeleton());
        }
        for (const entry of groupWindows(windows)) {
            if (entry.group)
                content.add_child(label(entry.group, 'ai-usage-group-name'));
            for (const window of entry.windows)
                content.add_child(this._buildWindow(window, now));
        }

        const message = this._messageFor(state, now, windows.length);
        if (message)
            content.add_child(this._buildMessage(message));
        return section;
    }

    _badgeFor(state, now) {
        const current = effectiveState(state, now);
        if (current === 'stale')
            return {text: _('Stale'), tone: 'warning'};
        if (current === 'unauthenticated')
            return {text: _('Sign in'), tone: 'warning'};
        if (current === 'rate-limited')
            return {text: _('Limited'), tone: 'warning'};
        if (current === 'unavailable')
            return {text: _('Unavailable'), tone: 'neutral'};
        if (current === 'error')
            return {text: _('Error'), tone: 'alert'};
        if (current === 'ready') {
            const limited = (state.windows ?? []).some(window =>
                (roundPercent(window.usedPercent) ?? 0) >= 100);
            if (limited)
                return {text: _('Limited'), tone: 'alert'};
        }
        return null;
    }

    _messageFor(state, now, windowCount) {
        const current = effectiveState(state, now);
        let tone = null;
        if (current === 'unauthenticated' || current === 'rate-limited' ||
            current === 'stale')
            tone = 'warning';
        else if (current === 'error')
            tone = 'alert';
        else if (current === 'unavailable')
            tone = 'neutral';

        if (!tone) {
            if (state.error)
                return {text: state.error, tone: 'neutral'};
            if (current !== 'loading' && windowCount === 0)
                return {text: _('No usage data'), tone: 'neutral'};
            return null;
        }

        let text = state.error;
        if (!text && current === 'stale')
            text = _('Showing last snapshot');
        if (!text) {
            if (current === 'unauthenticated')
                text = _('Sign in required');
            else if (current === 'rate-limited')
                text = _('Rate limited · retrying later');
            else if (current === 'unavailable')
                text = _('Usage data unavailable');
            else
                text = _('Unable to refresh');
        }
        return {text, tone};
    }

    _buildMessage(message) {
        const box = new St.BoxLayout({
            style_class: `ai-usage-message ai-usage-message-${message.tone}`,
            x_expand: true,
        });
        const iconName = message.tone === 'alert'
            ? 'dialog-error-symbolic'
            : message.tone === 'warning'
                ? 'dialog-warning-symbolic'
                : 'dialog-information-symbolic';
        box.add_child(new St.Icon({
            icon_name: iconName,
            icon_size: 12,
            style_class: 'ai-usage-message-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        box.add_child(wrapLabel(label(message.text,
            'ai-usage-message-text', {y_align: Clutter.ActorAlign.CENTER})));
        return box;
    }

    _buildSkeleton() {
        const root = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-window',
        });
        const row = new St.BoxLayout({style_class: 'ai-usage-window-row'});
        row.add_child(new St.Widget({
            style_class: 'ai-usage-skeleton ai-usage-skeleton-label',
        }));
        root.add_child(row);
        root.add_child(new St.Widget({
            style_class: 'ai-usage-skeleton ai-usage-skeleton-bar',
            x_expand: true,
        }));
        return root;
    }

    _buildWindow(window, now) {
        const root = new St.BoxLayout({
            ...VERTICAL_BOX,
            style_class: 'ai-usage-window',
        });
        const row = new St.BoxLayout({style_class: 'ai-usage-window-row'});
        const name = label(window.label, 'ai-usage-window-label', {
            x_expand: true,
        });
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(name);
        const reset = formatResetCountdown(window.resetAt, now);
        if (reset) {
            row.add_child(label(reset, 'ai-usage-reset', {
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        const displayed = roundPercent(window.usedPercent);
        const level = severityForPercent(displayed);
        row.add_child(label(
            displayed === null ? '—' : `${displayed}%`,
            `ai-usage-window-percent ai-level-${level}`, {
                y_align: Clutter.ActorAlign.CENTER,
            }));
        root.add_child(row);

        const track = new St.Widget({
            style_class: 'ai-usage-meter-track',
            layout_manager: new FillLayout(),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        track.add_child(new St.Widget({
            style_class: `ai-usage-meter-fill ai-level-${level}`,
        }));
        track.layout_manager.setFraction(meterFraction(window.usedPercent));
        root.add_child(track);
        return root;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._countdownTimerId) {
            GLib.source_remove(this._countdownTimerId);
            this._countdownTimerId = 0;
        }
        if (this._menuOpenChangedId) {
            this.menu.disconnect(this._menuOpenChangedId);
            this._menuOpenChangedId = 0;
        }
        if (this._refreshButton && this._refreshClickedId) {
            this._refreshButton.disconnect(this._refreshClickedId);
            this._refreshClickedId = 0;
        }
        if (this._settingsButton && this._settingsClickedId) {
            this._settingsButton.disconnect(this._settingsClickedId);
            this._settingsClickedId = 0;
        }
        if (this._interfaceSettings && this._colorSchemeId)
            this._interfaceSettings.disconnect(this._colorSchemeId);
        if (this._interfaceSettings && this._gtkThemeId)
            this._interfaceSettings.disconnect(this._gtkThemeId);
        this._colorSchemeId = 0;
        this._gtkThemeId = 0;
        super.destroy();
    }
});
