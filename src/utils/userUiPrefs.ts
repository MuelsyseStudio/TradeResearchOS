export type UserRolePreset = 'wave_research' | 'short_term_a' | 'all_features';

export interface UserUiPreferences {
  onboarded: boolean;
  role: UserRolePreset;
  focusProMode: boolean;
}

const UI_PREFS_KEY = 'srw_ui_role_prefs_v1';

export function loadUserUiPrefs(): UserUiPreferences {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object') {
        return {
          onboarded: Boolean(p.onboarded),
          role: ['wave_research', 'short_term_a', 'all_features'].includes(p.role) ? p.role : 'wave_research',
          focusProMode: Boolean(p.focusProMode),
        };
      }
    }
  } catch {
    // ignore
  }
  return {
    onboarded: false,
    role: 'wave_research',
    focusProMode: false,
  };
}

export function saveUserUiPrefs(prefs: UserUiPreferences): void {
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}
