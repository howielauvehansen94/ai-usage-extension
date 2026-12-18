import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class AiUsagePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: _('Usage checks'),
            description: _('How often the extension checks your provider usage.'),
        });
        const intervalRow = Adw.SpinRow.new_with_range(1, 120, 1);
        intervalRow.title = _('Check interval');
        intervalRow.subtitle = _('Minutes between automatic checks (1–120)');
        intervalRow.adjustment.page_increment = 5;
        settings.bind('refresh-interval-minutes', intervalRow, 'value',
            Gio.SettingsBindFlags.DEFAULT);
        group.add(intervalRow);
        page.add(group);
        window.add(page);
    }
}
