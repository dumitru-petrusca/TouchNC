import {machineProfileChannel} from '../events/eventbus';
import {isOffline} from '../http/connection';
import {sendHttpRequest, writeFile} from '../http/http';
import {messages} from '../messages/messages';
import {defaultMachineCuttingProfile, MachineCuttingProfile, sanitizeMachineProfile} from './feedsSpeeds';

/**
 * Persistence for the machine cutting profile (`machine.json` in FluidNC LocalFS + localStorage
 * cache for offline CAM, [R270]).
 */

export const MACHINE_PROFILE_FILE_NAME = 'machine.json';
const CACHE_KEY = 'touchnc.machine.profile';

let currentProfile: MachineCuttingProfile = readCachedProfile() ?? defaultMachineCuttingProfile();
let saveGeneration = 0;

function readCachedProfile(): MachineCuttingProfile | undefined {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return undefined;
    return sanitizeMachineProfile(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function writeCachedProfile(profile: MachineCuttingProfile): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(profile));
  } catch {
    // ignore storage quota / unavailable errors
  }
}

function cloneProfile(p: MachineCuttingProfile): MachineCuttingProfile {
  return JSON.parse(JSON.stringify(p));
}

/** Returns a defensive copy of the active machine cutting profile. */
export function getMachineProfile(): MachineCuttingProfile {
  return cloneProfile(currentProfile);
}

/** Loads `machine.json` from FluidNC LocalFS (falling back to cache/defaults on 404 or error). */
export async function loadMachineProfile(): Promise<MachineCuttingProfile> {
  if (isOffline()) {
    const cached = readCachedProfile();
    if (cached) {
      currentProfile = cached;
      machineProfileChannel.sendEvent();
    }
    return getMachineProfile();
  }
  const gen = saveGeneration;
  try {
    const text = await sendHttpRequest(`/${MACHINE_PROFILE_FILE_NAME}`);
    if (gen != saveGeneration) return getMachineProfile();
    const parsed = JSON.parse(text);
    currentProfile = sanitizeMachineProfile(parsed);
    writeCachedProfile(currentProfile);
    machineProfileChannel.sendEvent();
  } catch {
    // Missing machine.json (404) or offline: keep cached/default profile silently
  }
  return getMachineProfile();
}

/** Saves the updated machine cutting profile to localStorage immediately and LocalFS `machine.json` when online. */
export async function saveMachineProfile(next: MachineCuttingProfile): Promise<MachineCuttingProfile> {
  const sanitized = sanitizeMachineProfile(next);
  currentProfile = sanitized;
  saveGeneration++;
  writeCachedProfile(sanitized);
  machineProfileChannel.sendEvent();
  if (!isOffline()) {
    try {
      await writeFile(MACHINE_PROFILE_FILE_NAME, JSON.stringify(sanitized, null, 2));
    } catch (e) {
      messages.warning(`Cannot save ${MACHINE_PROFILE_FILE_NAME}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return getMachineProfile();
}

/** Resets the machine profile back to built-in defaults (saving immediately). */
export async function resetMachineProfile(): Promise<MachineCuttingProfile> {
  return saveMachineProfile(defaultMachineCuttingProfile());
}

/** Replaces the in-memory profile for unit tests without touching the network. */
export function setMachineProfileForTests(profile?: MachineCuttingProfile): void {
  currentProfile = profile ? sanitizeMachineProfile(profile) : defaultMachineCuttingProfile();
  saveGeneration++;
  writeCachedProfile(currentProfile);
}
