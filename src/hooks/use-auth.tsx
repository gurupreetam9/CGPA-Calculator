"use client";

import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from "react";
import {
  User,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
} from "firebase/auth";
import { getFirebaseAuth, getGoogleProvider } from "@/lib/firebase";
import { toast } from "@/hooks/use-toast";
import type { SemesterDetails } from "@/types";

export type SyncStatusType = "idle" | "syncing" | "synced" | "error";

export const SYNC_UID_STORAGE_KEY = "guruSyncUid";

interface AuthContextType {
  user: User | null;
  loading: boolean;
  syncStatus: SyncStatusType;
  lastSyncedTime: Date | null;
  syncErrorMessage: string | null;
  loginWithEmail: (email: string, password: string) => Promise<User>;
  signUpWithEmail: (email: string, password: string) => Promise<User>;
  loginWithGoogle: () => Promise<User>;
  logout: () => Promise<void>;
  triggerCloudSync: (
    semesters: Record<string, SemesterDetails>,
    selectedKey: string | null,
    options?: { keepalive?: boolean }
  ) => Promise<void>;
  pullAndMergeData: (localSemesters: Record<string, SemesterDetails>, localSelectedKey: string | null) => Promise<{
    mergedSemesters: Record<string, SemesterDetails>;
    mergedSelectedKey: string | null;
    synced: boolean;
  }>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function getSemesterStats(sem: SemesterDetails) {
  const courses = Array.isArray(sem.courses) ? sem.courses : [];
  const totalCourses = courses.length;
  const gradedCourses = courses.filter((c) => c.gradePoint > 0).length;
  const hasGrades = gradedCourses > 0 || (sem.sgpa !== null && sem.sgpa > 0);
  const hasCourseList = !sem.isManual && totalCourses > 0;
  return { totalCourses, gradedCourses, hasGrades, hasCourseList };
}

export function hasAnyGradedData(semesters: Record<string, SemesterDetails>): boolean {
  return Object.values(semesters).some((sem) => getSemesterStats(sem).hasGrades);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.prototype.hasOwnProperty.call(bObj, key) && deepEqual(aObj[key], bObj[key]));
}

export function areSemestersEqual(
  a: Record<string, SemesterDetails>,
  b: Record<string, SemesterDetails>
): boolean {
  return deepEqual(a, b);
}

// Helper to merge local storage data with cloud data safely
export function mergeSemesters(
  local: Record<string, SemesterDetails>,
  cloud: Record<string, SemesterDetails>
): Record<string, SemesterDetails> {
  const merged: Record<string, SemesterDetails> = { ...cloud };

  for (const key in local) {
    if (!Object.prototype.hasOwnProperty.call(local, key)) continue;
    const localSem = local[key];

    if (!merged[key]) {
      merged[key] = localSem;
      continue;
    }

    const cloudSem = merged[key];
    if (deepEqual(localSem, cloudSem)) {
      merged[key] = cloudSem;
      continue;
    }

    const localStats = getSemesterStats(localSem);
    const cloudStats = getSemesterStats(cloudSem);

    // 1. Prefer course-based data over manual entry when one has actual courses
    if (!localStats.hasCourseList && cloudStats.hasCourseList) {
      merged[key] = cloudSem;
    } else if (localStats.hasCourseList && !cloudStats.hasCourseList) {
      merged[key] = localSem;
    } else if (cloudStats.hasGrades && !localStats.hasGrades) {
      // 2. Never overwrite a graded cloud semester with an ungraded local default semester
      merged[key] = cloudSem;
    } else if (localStats.hasGrades && !cloudStats.hasGrades) {
      merged[key] = localSem;
    } else if (localStats.gradedCourses !== cloudStats.gradedCourses) {
      // 3. Prefer whichever has more graded courses
      merged[key] = localStats.gradedCourses > cloudStats.gradedCourses ? localSem : cloudSem;
    } else if (localStats.totalCourses !== cloudStats.totalCourses) {
      // 4. Prefer whichever has more courses
      merged[key] = localStats.totalCourses > cloudStats.totalCourses ? localSem : cloudSem;
    } else {
      // 5. Same graded & total counts (e.g. local edit): keep local
      merged[key] = localSem;
    }
  }
  return merged;
}

// BUG-2 fix: Helper to make authenticated API calls to /api/sync
// instead of calling the database directly from the client.
async function syncApiCall(
  method: 'GET' | 'POST',
  user: User,
  body?: any,
  options?: { keepalive?: boolean }
): Promise<any> {
  const idToken = await user.getIdToken();

  const fetchOptions: RequestInit = {
    method,
    headers: {
      'Authorization': `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    keepalive: options?.keepalive,
  };

  if (body && method === 'POST') {
    fetchOptions.body = JSON.stringify(body);
  }

  const res = await fetch('/api/sync', fetchOptions);

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || `Sync API error: ${res.status}`);
  }

  return res.json();
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncStatus, setSyncStatus] = useState<SyncStatusType>("idle");
  const [lastSyncedTime, setLastSyncedTime] = useState<Date | null>(null);
  const [syncErrorMessage, setSyncErrorMessage] = useState<string | null>(null);
  
  // BUG-6 fix: Update ref directly in the onAuthStateChanged callback
  // so it's always current before any React effects run.
  const userRef = useRef<User | null>(null);

  // Auth State Listener
  useEffect(() => {
    try {
      const auth = getFirebaseAuth();
      const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
        userRef.current = currentUser; // BUG-6: update ref immediately
        setUser(currentUser);
        setLoading(false);
        if (!currentUser) {
          setSyncStatus("idle");
          setLastSyncedTime(null);
        }
      });
      return () => unsubscribe();
    } catch (error) {
      // If Firebase fails to initialize (e.g., missing env vars on Vercel),
      // don't leave the app stuck on the loading screen forever.
      console.error("Firebase Auth initialization failed:", error);
      setLoading(false);
    }
  }, []);

  // Email/Password Login
  const loginWithEmail = async (email: string, password: string) => {
    try {
      const auth = getFirebaseAuth();
      const result = await signInWithEmailAndPassword(auth, email, password);
      toast({
        title: "Signed In Successfully",
        description: `Welcome back, ${result.user.email}!`,
      });
      return result.user;
    } catch (error: any) {
      console.error("Firebase Login Error", error);
      let message = "Invalid email or password.";
      if (error.code === "auth/user-not-found" || error.code === "auth/wrong-password" || error.code === "auth/invalid-credential") {
        message = "Incorrect email or password.";
      } else if (error.code === "auth/invalid-email") {
        message = "Invalid email format.";
      } else if (error.code === "auth/too-many-requests") {
        message = "Account locked temporarily due to too many failed attempts. Try again later.";
      }
      toast({
        title: "Authentication Failed",
        description: message,
        variant: "destructive",
      });
      throw error;
    }
  };

  // Email/Password Registration
  const signUpWithEmail = async (email: string, password: string) => {
    try {
      const auth = getFirebaseAuth();
      const result = await createUserWithEmailAndPassword(auth, email, password);
      toast({
        title: "Account Created Successfully",
        description: `Welcome to Guru! Cloud syncing is now active.`,
      });
      return result.user;
    } catch (error: any) {
      console.error("Firebase Registration Error", error);
      let message = "Could not register account. Please try again.";
      if (error.code === "auth/email-already-in-use") {
        message = "This email is already in use by another account.";
      } else if (error.code === "auth/weak-password") {
        message = "Password must be at least 6 characters long.";
      } else if (error.code === "auth/invalid-email") {
        message = "Invalid email format.";
      }
      toast({
        title: "Registration Failed",
        description: message,
        variant: "destructive",
      });
      throw error;
    }
  };

  // Google OAuth Login
  const loginWithGoogle = async () => {
    try {
      const auth = getFirebaseAuth();
      const result = await signInWithPopup(auth, getGoogleProvider());
      toast({
        title: "Signed In with Google",
        description: `Welcome, ${result.user.displayName || result.user.email}!`,
      });
      return result.user;
    } catch (error: any) {
      console.error("Google Auth Error", error);
      toast({
        title: "Google Authentication Failed",
        description: error.message || "An issue occurred during Google Sign-in.",
        variant: "destructive",
      });
      throw error;
    }
  };

  // Log Out
  const logout = async () => {
    try {
      const auth = getFirebaseAuth();
      await signOut(auth);
      toast({
        title: "Signed Out",
        description: "You have logged out. App will now save data locally.",
      });
    } catch (error: any) {
      console.error("Logout Error", error);
      toast({
        title: "Sign Out Failed",
        description: "An error occurred while logging out.",
        variant: "destructive",
      });
    }
  };

  // BUG-2 fix: Save data via authenticated API route instead of direct database client
  const triggerCloudSync = useCallback(async (
    semesters: Record<string, SemesterDetails>,
    selectedKey: string | null,
    options?: { keepalive?: boolean }
  ) => {
    const currentUser = userRef.current;
    if (!currentUser) return;

    setSyncStatus("syncing");
    setSyncErrorMessage(null);

    try {
      await syncApiCall(
        'POST',
        currentUser,
        {
          semesters_data: semesters,
          selected_semester_key: selectedKey,
        },
        options
      );

      if (typeof window !== "undefined") {
        localStorage.setItem(SYNC_UID_STORAGE_KEY, currentUser.uid);
      }

      setSyncStatus("synced");
      setLastSyncedTime(new Date());
    } catch (error: any) {
      console.error("Cloud Sync Error:", error);
      setSyncStatus("error");
      setSyncErrorMessage(error.message || "Could not sync data to cloud.");
      // Notify user only periodically to avoid alert fatigue
      toast({
        title: "Cloud Sync Failed",
        description: "We couldn't backup your data. Saving locally instead.",
        variant: "destructive",
      });
    }
  }, []);

  // BUG-2 fix: Fetch Cloud data via authenticated API route and merge with Local Storage data
  const pullAndMergeData = useCallback(async (
    localSemesters: Record<string, SemesterDetails>,
    localSelectedKey: string | null
  ): Promise<{
    mergedSemesters: Record<string, SemesterDetails>;
    mergedSelectedKey: string | null;
    synced: boolean;
  }> => {
    const currentUser = userRef.current;
    if (!currentUser) {
      return { mergedSemesters: localSemesters, mergedSelectedKey: localSelectedKey, synced: false };
    }

    setSyncStatus("syncing");
    setSyncErrorMessage(null);

    // Prevent another user's leftover browser data from merging into this account
    const storedSyncUid =
      typeof window !== "undefined" ? localStorage.getItem(SYNC_UID_STORAGE_KEY) : null;
    const isDifferentUser = Boolean(storedSyncUid && storedSyncUid !== currentUser.uid);
    const effectiveLocalSemesters = isDifferentUser ? {} : localSemesters;
    const effectiveLocalSelectedKey = isDifferentUser ? null : localSelectedKey;

    try {
      const response = await syncApiCall('GET', currentUser);
      const data = response.data;

      if (!data) {
        // Cloud has no data yet.
        // BUG-7 fix: Only upload if local data is not empty.
        const hasLocalData = Object.keys(effectiveLocalSemesters).length > 0;
        if (hasLocalData) {
          await syncApiCall('POST', currentUser, {
            semesters_data: effectiveLocalSemesters,
            selected_semester_key: effectiveLocalSelectedKey,
          });
        }
        if (typeof window !== "undefined") {
          localStorage.setItem(SYNC_UID_STORAGE_KEY, currentUser.uid);
        }
        setSyncStatus("synced");
        setLastSyncedTime(new Date());
        return {
          mergedSemesters: effectiveLocalSemesters,
          mergedSelectedKey: effectiveLocalSelectedKey,
          synced: true,
        };
      }

      // Cloud has data. Let's merge it!
      const cloudSemesters = (data.semesters_data as Record<string, SemesterDetails>) || {};
      const cloudSelectedKey = data.selected_semester_key || null;

      const mergedSem = mergeSemesters(effectiveLocalSemesters, cloudSemesters);
      // Only prefer local selected key over cloud if local has actual graded data;
      // otherwise restore the user's saved cloud semester selection.
      const mergedKey = hasAnyGradedData(effectiveLocalSemesters)
        ? effectiveLocalSelectedKey || cloudSelectedKey
        : cloudSelectedKey || effectiveLocalSelectedKey;

      // Save the merged result back to cloud only if content actually changed
      const hasChanges =
        !areSemestersEqual(mergedSem, cloudSemesters) || mergedKey !== cloudSelectedKey;
      if (hasChanges) {
        await syncApiCall('POST', currentUser, {
          semesters_data: mergedSem,
          selected_semester_key: mergedKey,
        });
      }

      if (typeof window !== "undefined") {
        localStorage.setItem(SYNC_UID_STORAGE_KEY, currentUser.uid);
      }

      setSyncStatus("synced");
      setLastSyncedTime(new Date());
      return { mergedSemesters: mergedSem, mergedSelectedKey: mergedKey, synced: true };
    } catch (error: any) {
      console.error("Error pulling and merging cloud data:", error);
      setSyncStatus("error");
      setSyncErrorMessage(error.message || "Failed to load cloud backup.");
      toast({
        title: "Sync Warning",
        description: "Failed to download cloud data. Using local browser data instead.",
        variant: "destructive",
      });
      return { mergedSemesters: localSemesters, mergedSelectedKey: localSelectedKey, synced: false };
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        syncStatus,
        lastSyncedTime,
        syncErrorMessage,
        loginWithEmail,
        signUpWithEmail,
        loginWithGoogle,
        logout,
        triggerCloudSync,
        pullAndMergeData,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
