using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace RixuDesktop
{
    internal sealed class ApiResult
    {
        public int Status;
        public string Reason;
        public Dictionary<string, object> Body;
    }

    // 日序桌面版的后端：本机数据镜像、自动轮转备份、提醒调度与稍后/补发状态。
    // 与 server.js 的 Node 后端保持相同的 HTTP 接口和文件格式。
    internal static partial class Program
    {
        private const long CatchUpMs = 24L * 60 * 60 * 1000;
        private const int MaxRuntimeEvents = 100;
        private static readonly DateTime EpochUtc = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        private static readonly Regex BackupNameRe = new Regex(@"^rixu-\d{8}-\d{6}-\d{3}-[a-z-]+\d*\.json$", RegexOptions.Compiled);

        private static readonly object BackendLock = new object();
        private static readonly JavaScriptSerializer Json = CreateJson();
        private static readonly ConcurrentQueue<Dictionary<string, object>> PendingToasts = new ConcurrentQueue<Dictionary<string, object>>();

        private static string dataDir;
        private static string backupDir;
        private static string stateFile;
        private static string runtimeFile;
        private static int backupKeep = 30;
        private static long backupMinIntervalMs = 30000;
        private static bool engineEnabled = true;
        private static bool toastEnabled = true;
        private static bool fakeClock;
        private static long fakeNowMs;
        private static bool registryDisabled;

        private static string startedAtIso;
        private static Dictionary<string, object> storeData;
        private static long storeRevision;
        private static string storeSavedAt;
        private static string storeHash = "";
        private static string recoveryNotice = "";
        private static string lastError = "";

        private static Dictionary<string, object> runtimeReminders = new Dictionary<string, object>();
        private static List<Dictionary<string, object>> runtimeEvents = new List<Dictionary<string, object>>();
        private static long nextEventId;
        private static string lastScanAt;
        private static string lastWakeAt;

        private static string lastBackupHash = "";
        private static long lastBackupMsReal;
        private static Timer backupTimer;
        private static Timer engineTimer;
        private static long lastEngineTickReal;
        private static bool backendInitialized;

        static JavaScriptSerializer CreateJson()
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            ser.RecursionLimit = 100;
            return ser;
        }

        /* ------------------------------------------------------------------ *
         *  配置与时间
         * ------------------------------------------------------------------ */

        private static long RealNowMs()
        {
            return ToUnixMs(DateTime.UtcNow);
        }

        private static long NowMs()
        {
            return fakeClock ? fakeNowMs : RealNowMs();
        }

        private static long ToUnixMs(DateTime utc)
        {
            return (long)Math.Round((utc - EpochUtc).TotalMilliseconds);
        }

        private static string Iso(long utcMs)
        {
            return EpochUtc.AddMilliseconds(utcMs).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        }

        private static bool TryParseIso(string s, out long utcMs)
        {
            utcMs = 0;
            if (string.IsNullOrEmpty(s)) return false;
            DateTimeOffset dto;
            if (!DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out dto)) return false;
            utcMs = ToUnixMs(dto.UtcDateTime);
            return true;
        }

        private static string StampName(long utcMs)
        {
            DateTime local = EpochUtc.AddMilliseconds(utcMs).ToLocalTime();
            return local.ToString("yyyyMMdd-HHmmss-fff", CultureInfo.InvariantCulture);
        }

        private static void ConfigureBackend(string dataDirectory, string backupDirectory)
        {
            dataDir = dataDirectory;
            backupDir = backupDirectory;
            stateFile = Path.Combine(dataDir, "data.json");
            runtimeFile = Path.Combine(dataDir, "runtime.json");
            startedAtIso = Iso(RealNowMs());

            int keep;
            if (int.TryParse(Env("RIXU_BACKUP_KEEP"), NumberStyles.Integer, CultureInfo.InvariantCulture, out keep))
                backupKeep = Math.Max(3, Math.Min(200, keep));
            long interval;
            if (long.TryParse(Env("RIXU_BACKUP_INTERVAL_MS"), NumberStyles.Integer, CultureInfo.InvariantCulture, out interval))
                backupMinIntervalMs = Math.Max(0, Math.Min(3600000, interval));
            engineEnabled = Env("RIXU_DISABLE_REMINDERS") != "1";
            toastEnabled = Env("RIXU_NO_TOAST") != "1";
            registryDisabled = Env("RIXU_NO_REGISTRY") == "1";

            string fake = Env("RIXU_FAKE_NOW");
            long parsed;
            if (fake.Length > 0 && TryParseIso(fake, out parsed))
            {
                fakeClock = true;
                fakeNowMs = parsed;
            }
            backendInitialized = true;
        }

        /* ------------------------------------------------------------------ *
         *  JSON 小工具
         * ------------------------------------------------------------------ */

        private static Dictionary<string, object> AsDict(object o)
        {
            return o as Dictionary<string, object>;
        }

        private static object[] AsArray(object o)
        {
            if (o == null) return null;
            object[] arr = o as object[];
            if (arr != null) return arr;
            if (o is string || o is Dictionary<string, object>) return null;
            // JavaScriptSerializer 在不同引用/版本下可能返回 object[] 或其它列表类型，统一转成 object[]
            System.Collections.IEnumerable en = o as System.Collections.IEnumerable;
            if (en == null) return null;
            List<object> items = new List<object>();
            foreach (object item in en) items.Add(item);
            return items.ToArray();
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is string) return (string)v;
            return "";
        }

        private static bool BoolVal(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is bool) return (bool)v;
            return false;
        }

        private static bool HasVal(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null && !(v is string && ((string)v).Length == 0);
        }

        private static long LongVal(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return 0;
            try
            {
                if (v is int) return (int)v;
                if (v is long) return (long)v;
                if (v is double) return (long)(double)v;
                if (v is decimal) return (long)(decimal)v;
                return Convert.ToInt64(v, CultureInfo.InvariantCulture);
            }
            catch (Exception) { return 0; }
        }

        private static bool SettingBool(Dictionary<string, object> settings, string key, bool defaultValue)
        {
            if (settings == null) return defaultValue;
            object v;
            if (settings.TryGetValue(key, out v) && v is bool) return (bool)v;
            return defaultValue;
        }

        private static void Log(string message)
        {
            try { Program.LogLine(message); } catch (Exception) { }
        }

        /* ------------------------------------------------------------------ *
         *  数据镜像与自动轮转备份
         * ------------------------------------------------------------------ */

        private static Dictionary<string, object> CleanState(Dictionary<string, object> raw)
        {
            if (raw == null) throw new ArgumentException("数据格式不正确：缺少 tasks 数组");
            object tasksVal;
            object[] tasks = raw.TryGetValue("tasks", out tasksVal) ? AsArray(tasksVal) : null;
            if (tasks == null)
                throw new ArgumentException("数据格式不正确：缺少 tasks 数组");
            Dictionary<string, object> data = new Dictionary<string, object>();
            data["app"] = "日序";
            data["version"] = 1;
            data["tasks"] = tasks;
            object t;
            data["templates"] = raw.TryGetValue("templates", out t) && AsArray(t) != null ? AsArray(t) : new object[0];
            data["reminders"] = raw.TryGetValue("reminders", out t) && AsArray(t) != null ? AsArray(t) : new object[0];
            data["settings"] = raw.TryGetValue("settings", out t) && t is Dictionary<string, object> ? t : new Dictionary<string, object>();
            return data;
        }

        private static string ComputeHash(Dictionary<string, object> data)
        {
            Dictionary<string, object> canonical = new Dictionary<string, object>();
            string[] keys = new string[] { "tasks", "templates", "reminders", "settings" };
            for (int i = 0; i < keys.Length; i++)
            {
                object v;
                if (data.TryGetValue(keys[i], out v)) canonical[keys[i]] = v;
            }
            string json = Json.Serialize(canonical);
            using (SHA1 sha = SHA1.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(json));
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static void AtomicWrite(string file, string text)
        {
            string dir = Path.GetDirectoryName(file);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            string tmp = file + ".tmp-" + System.Diagnostics.Process.GetCurrentProcess().Id + "-" + DateTime.UtcNow.Ticks;
            File.WriteAllText(tmp, text, new UTF8Encoding(false));
            try
            {
                if (File.Exists(file))
                {
                    try { File.Replace(tmp, file, null); }
                    catch (Exception) { File.Copy(tmp, file, true); try { File.Delete(tmp); } catch (Exception) { } }
                }
                else File.Move(tmp, file);
            }
            catch (Exception)
            {
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch (Exception) { }
                throw;
            }
        }

        private static string SafeReason(string reason)
        {
            string s = (reason ?? "auto").ToLowerInvariant();
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < s.Length && sb.Length < 24; i++)
            {
                char ch = s[i];
                if ((ch >= 'a' && ch <= 'z') || ch == '-') sb.Append(ch);
            }
            return sb.Length == 0 ? "auto" : sb.ToString();
        }

        private static List<string> ListBackupNames()
        {
            List<string> names = new List<string>();
            try
            {
                if (!Directory.Exists(backupDir)) return names;
                string[] files = Directory.GetFiles(backupDir, "rixu-*.json");
                for (int i = 0; i < files.Length; i++)
                {
                    string name = Path.GetFileName(files[i]);
                    if (BackupNameRe.IsMatch(name)) names.Add(name);
                }
                names.Sort(StringComparer.Ordinal);
            }
            catch (Exception) { }
            return names;
        }

        private static Dictionary<string, object> DescribeBackup(string name)
        {
            Dictionary<string, object> info = new Dictionary<string, object>();
            info["name"] = name;
            info["valid"] = false;
            info["reason"] = "";
            info["tasks"] = 0;
            info["templates"] = 0;
            info["reminders"] = 0;
            try
            {
                string path = Path.Combine(backupDir, name);
                FileInfo fi = new FileInfo(path);
                info["size"] = fi.Length;
                info["mtime"] = fi.LastWriteTimeUtc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
                string text = File.ReadAllText(path, Encoding.UTF8);
                Dictionary<string, object> raw = Json.Deserialize<Dictionary<string, object>>(text);
                if (raw == null) return info;
                object tasksObj;
                if (!raw.TryGetValue("tasks", out tasksObj) || AsArray(tasksObj) == null) return info;
                Dictionary<string, object> data = CleanState(raw);
                info["valid"] = true;
                info["tasks"] = ((object[])data["tasks"]).Length;
                info["templates"] = ((object[])data["templates"]).Length;
                info["reminders"] = ((object[])data["reminders"]).Length;
                string savedAt = Str(raw, "savedAt");
                info["savedAt"] = savedAt.Length > 0 ? savedAt : info["mtime"];
                info["reason"] = Str(raw, "backupReason");
            }
            catch (Exception)
            {
                try
                {
                    FileInfo fi = new FileInfo(Path.Combine(backupDir, name));
                    info["size"] = fi.Length;
                    info["mtime"] = fi.LastWriteTimeUtc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
                }
                catch (Exception) { }
            }
            return info;
        }

        private static List<Dictionary<string, object>> ListBackups()
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            List<string> names = ListBackupNames();
            for (int i = names.Count - 1; i >= 0; i--) list.Add(DescribeBackup(names[i]));
            return list;
        }

        private static void PruneBackupsLocked()
        {
            List<string> names = ListBackupNames();
            while (names.Count > backupKeep)
            {
                string oldest = names[0];
                names.RemoveAt(0);
                try { File.Delete(Path.Combine(backupDir, oldest)); } catch (Exception) { }
            }
        }

        private static string CreateBackupLocked(string reason)
        {
            if (storeData == null) return null;
            Directory.CreateDirectory(backupDir);
            string r = SafeReason(reason);
            string baseName = "rixu-" + StampName(NowMs()) + "-" + r;
            string name = baseName + ".json";
            int n = 1;
            while (File.Exists(Path.Combine(backupDir, name)))
            {
                n++;
                name = baseName + n.ToString(CultureInfo.InvariantCulture) + ".json";
            }
            Dictionary<string, object> payload = new Dictionary<string, object>(storeData);
            payload["backupReason"] = r;
            payload["savedAt"] = storeSavedAt ?? Iso(NowMs());
            payload["revision"] = storeRevision;
            AtomicWrite(Path.Combine(backupDir, name), Json.Serialize(payload));
            lastBackupMsReal = RealNowMs();
            lastBackupHash = storeHash ?? "";
            PruneBackupsLocked();
            Log("备份已写入 " + name);
            return name;
        }

        private static void BackupTimerTick(object state)
        {
            try
            {
                lock (BackendLock)
                {
                    backupTimer = null;
                    if (storeData == null) return;
                    if ((storeHash ?? "") == lastBackupHash) return;
                    CreateBackupLocked("auto");
                }
            }
            catch (Exception ex)
            {
                lastError = "自动备份失败：" + ex.Message;
                Log(lastError);
            }
        }

        private static void ScheduleBackupLocked(long delayMs)
        {
            if (backupTimer != null) backupTimer.Dispose();
            backupTimer = new Timer(BackupTimerTick, null, Math.Max(20, delayMs), Timeout.Infinite);
        }

        private static string MaybeBackupLocked(string reason)
        {
            if (storeData == null) return null;
            if (reason == "auto")
            {
                string hash = storeHash ?? "";
                if (hash == lastBackupHash) return null;
                long elapsed = RealNowMs() - lastBackupMsReal;
                if (lastBackupMsReal > 0 && elapsed < backupMinIntervalMs)
                {
                    ScheduleBackupLocked(backupMinIntervalMs - elapsed + 60);
                    return null;
                }
                return CreateBackupLocked("auto");
            }
            return CreateBackupLocked(reason);
        }

        private static bool RestoreFromLatestBackupLocked(string notice)
        {
            List<string> names = ListBackupNames();
            for (int i = names.Count - 1; i >= 0; i--)
            {
                string name = names[i];
                try
                {
                    string path = Path.Combine(backupDir, name);
                    Dictionary<string, object> raw = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(path, Encoding.UTF8));
                    Dictionary<string, object> data = CleanState(raw);
                    storeData = data;
                    storeHash = ComputeHash(data);
                    long rev = LongVal(raw, "revision");
                    if (rev > storeRevision) storeRevision = rev;
                    string savedAt = Str(raw, "savedAt");
                    storeSavedAt = savedAt.Length > 0 ? savedAt : Iso(NowMs());
                    Dictionary<string, object> toWrite = new Dictionary<string, object>(data);
                    toWrite["savedAt"] = storeSavedAt;
                    toWrite["revision"] = storeRevision;
                    AtomicWrite(stateFile, Json.Serialize(toWrite));
                    lastBackupHash = storeHash;
                    lastBackupMsReal = 0;
                    recoveryNotice = notice + "：" + name;
                    Log(recoveryNotice);
                    return true;
                }
                catch (Exception) { /* 尝试更旧的备份 */ }
            }
            return false;
        }

        private static void LoadStoreLocked()
        {
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(backupDir);
            LoadRuntimeLocked();

            List<string> names = ListBackupNames();
            if (names.Count > 0)
            {
                try
                {
                    Dictionary<string, object> latest = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(backupDir, names[names.Count - 1]), Encoding.UTF8));
                    Dictionary<string, object> data = CleanState(latest);
                    lastBackupHash = ComputeHash(data);
                }
                catch (Exception) { lastBackupHash = ""; }
            }

            bool loaded = false;
            if (File.Exists(stateFile))
            {
                try
                {
                    string text = File.ReadAllText(stateFile, Encoding.UTF8);
                    Dictionary<string, object> raw = Json.Deserialize<Dictionary<string, object>>(text);
                    Dictionary<string, object> data = CleanState(raw);
                    storeData = data;
                    storeHash = ComputeHash(data);
                    storeRevision = LongVal(raw, "revision");
                    string savedAt = Str(raw, "savedAt");
                    storeSavedAt = savedAt.Length > 0 ? savedAt : Iso(NowMs());
                    loaded = true;
                }
                catch (Exception ex)
                {
                    Log("data.json 读取失败：" + ex.Message);
                    try { File.Move(stateFile, stateFile + ".corrupt-" + StampName(RealNowMs()) + ".json"); } catch (Exception) { }
                    loaded = RestoreFromLatestBackupLocked("数据文件损坏，已自动从本机最新备份恢复");
                    if (!loaded) recoveryNotice = "本机数据文件读取失败，且没有可用备份；可以从浏览器本地存储继续使用。";
                }
            }
            else if (names.Count > 0)
            {
                loaded = RestoreFromLatestBackupLocked("本机数据文件缺失，已用最新自动备份恢复");
            }

            lastBackupMsReal = 0;
            if (storeData != null && (storeHash ?? "") != lastBackupHash)
            {
                try { CreateBackupLocked("startup"); }
                catch (Exception ex) { lastError = "启动备份失败：" + ex.Message; Log(lastError); }
            }
        }

        private static void RestoreRuntimeDefaultsLocked()
        {
            runtimeReminders = new Dictionary<string, object>();
            runtimeEvents = new List<Dictionary<string, object>>();
            nextEventId = 0;
            lastScanAt = null;
            lastWakeAt = null;
        }

        private static void LoadRuntimeLocked()
        {
            RestoreRuntimeDefaultsLocked();
            if (!File.Exists(runtimeFile)) return;
            try
            {
                Dictionary<string, object> raw = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(runtimeFile, Encoding.UTF8));
                if (raw == null) return;
                Dictionary<string, object> rem = null;
                object v;
                if (raw.TryGetValue("reminders", out v)) rem = AsDict(v);
                if (rem != null) runtimeReminders = rem;
                object[] evs = null;
                if (raw.TryGetValue("events", out v)) evs = AsArray(v);
                if (evs != null)
                {
                    for (int i = 0; i < evs.Length; i++)
                    {
                        Dictionary<string, object> e = AsDict(evs[i]);
                        if (e != null) runtimeEvents.Add(e);
                    }
                    if (runtimeEvents.Count > MaxRuntimeEvents)
                        runtimeEvents.RemoveRange(0, runtimeEvents.Count - MaxRuntimeEvents);
                }
                nextEventId = LongVal(raw, "nextEventId");
                for (int i = 0; i < runtimeEvents.Count; i++)
                {
                    long id = LongVal(runtimeEvents[i], "id");
                    if (id > nextEventId) nextEventId = id;
                }
                lastScanAt = Str(raw, "lastScanAt");
                lastWakeAt = Str(raw, "lastWakeAt");
            }
            catch (Exception ex)
            {
                Log("runtime.json 无法读取，已重置提醒运行状态（不影响任务数据）：" + ex.Message);
                try { File.Copy(runtimeFile, runtimeFile + ".corrupt-" + StampName(RealNowMs()), true); } catch (Exception) { }
                RestoreRuntimeDefaultsLocked();
            }
        }

        private static void SaveRuntimeLocked()
        {
            try
            {
                Dictionary<string, object> raw = new Dictionary<string, object>();
                raw["version"] = 1;
                raw["reminders"] = runtimeReminders;
                raw["events"] = runtimeEvents;
                raw["nextEventId"] = nextEventId;
                raw["lastScanAt"] = lastScanAt;
                raw["lastWakeAt"] = lastWakeAt;
                AtomicWrite(runtimeFile, Json.Serialize(raw));
            }
            catch (Exception ex)
            {
                lastError = "保存提醒运行状态失败：" + ex.Message;
                Log(lastError);
            }
        }

        /* ------------------------------------------------------------------ *
         *  提醒调度
         * ------------------------------------------------------------------ */

        private static bool TryTaskDue(Dictionary<string, object> t, out long dueMs)
        {
            dueMs = 0;
            if (t == null) return false;
            string dateStr = Str(t, "date");
            string timeStr = Str(t, "time");
            if (dateStr.Length != 10 || timeStr.Length != 5) return false;
            DateTime d;
            if (!DateTime.TryParseExact(dateStr + " " + timeStr, "yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out d)) return false;
            DateTime local = new DateTime(d.Year, d.Month, d.Day, d.Hour, d.Minute, 0, DateTimeKind.Local);
            dueMs = ToUnixMs(new DateTimeOffset(local).UtcDateTime);
            return true;
        }

        private static bool EventActionableLocked(Dictionary<string, object> ev)
        {
            string key = Str(ev, "key");
            object obj;
            if (!runtimeReminders.TryGetValue(key, out obj)) return false;
            Dictionary<string, object> ent = AsDict(obj);
            if (ent == null) return false;
            if (Str(ent, "firedAt") != Str(ev, "firedAt")) return false;
            if (HasVal(ent, "doneAt") || HasVal(ent, "dismissedAt") || HasVal(ent, "snoozedUntil")) return false;
            return true;
        }

        private static string NextReminderAtLocked()
        {
            if (storeData == null) return null;
            Dictionary<string, object> settings = null;
            object v;
            if (storeData.TryGetValue("settings", out v)) settings = AsDict(v);
            if (settings != null && settings.ContainsKey("reminders") && settings["reminders"] is bool && !(bool)settings["reminders"]) return null;
            object[] tasks = null;
            if (storeData.TryGetValue("tasks", out v)) tasks = AsArray(v);
            if (tasks == null) return null;
            long now = NowMs();
            bool hasNext = false;
            long next = long.MaxValue;
            for (int i = 0; i < tasks.Length; i++)
            {
                Dictionary<string, object> t = AsDict(tasks[i]);
                if (t == null || BoolVal(t, "done") || !BoolVal(t, "remind") || Str(t, "time").Length == 0) continue;
                long due;
                if (!TryTaskDue(t, out due)) continue;
                string key = Str(t, "id") + "|" + Str(t, "date") + "|" + Str(t, "time");
                object obj;
                Dictionary<string, object> ent = null;
                if (runtimeReminders.TryGetValue(key, out obj)) ent = AsDict(obj);
                long at = due;
                if (ent != null)
                {
                    if (HasVal(ent, "expiredAt") || HasVal(ent, "dismissedAt") || HasVal(ent, "doneAt")) continue;
                    string snoozed = Str(ent, "snoozedUntil");
                    long snapped;
                    if (snoozed.Length > 0 && TryParseIso(snoozed, out snapped)) at = snapped;
                    else if (HasVal(ent, "firedAt")) continue;
                }
                if (at < now) at = now;
                if (!hasNext || at < next) { hasNext = true; next = at; }
            }
            return hasNext ? Iso(next) : null;
        }

        private static bool HasReminderSettingsOn(Dictionary<string, object> data)
        {
            if (data == null) return false;
            Dictionary<string, object> settings = null;
            object v;
            if (data.TryGetValue("settings", out v)) settings = AsDict(v);
            return SettingBool(settings, "reminders", true);
        }

        private static bool ScanRemindersLocked()
        {
            if (!engineEnabled) return false;
            Dictionary<string, object> data = storeData;
            if (data == null) return false;
            if (!HasReminderSettingsOn(data)) return false;
            Dictionary<string, object> settings = null;
            object sv;
            if (data.TryGetValue("settings", out sv)) settings = AsDict(sv);
            bool catchUpEnabled = SettingBool(settings, "catchUp", true);
            object tv;
            object[] tasks = data.TryGetValue("tasks", out tv) ? AsArray(tv) : null;
            if (tasks == null) return false;

            long now = NowMs();
            bool changed = false;
            List<Dictionary<string, object>> fired = new List<Dictionary<string, object>>();
            for (int i = 0; i < tasks.Length; i++)
            {
                Dictionary<string, object> t = AsDict(tasks[i]);
                if (t == null || BoolVal(t, "done") || !BoolVal(t, "remind") || Str(t, "time").Length == 0) continue;
                long due;
                if (!TryTaskDue(t, out due) || now < due) continue;
                string id = Str(t, "id");
                string dateStr = Str(t, "date");
                string timeStr = Str(t, "time");
                string key = id + "|" + dateStr + "|" + timeStr;
                long createdMs;
                bool hasCreated = TryParseIso(Str(t, "createdAt"), out createdMs);
                bool addedLate = hasCreated && createdMs > due + 60000;

                object obj;
                Dictionary<string, object> ent = null;
                if (runtimeReminders.TryGetValue(key, out obj)) ent = AsDict(obj);
                if (ent == null)
                {
                    string reminded = Str(t, "remindedAt");
                    if (reminded.Length > 0)
                    {
                        ent = new Dictionary<string, object>();
                        ent["firedAt"] = reminded;
                        ent["inherited"] = true;
                        runtimeReminders[key] = ent;
                        changed = true;
                        continue;
                    }
                    long late = now - due;
                    if (late > CatchUpMs || (late > 60000 && (!catchUpEnabled || addedLate)))
                    {
                        ent = new Dictionary<string, object>();
                        ent["expiredAt"] = Iso(now);
                        runtimeReminders[key] = ent;
                        changed = true;
                        continue;
                    }
                    ent = new Dictionary<string, object>();
                    runtimeReminders[key] = ent;
                }
                if (HasVal(ent, "doneAt") || HasVal(ent, "dismissedAt")) continue;
                string snoozed = Str(ent, "snoozedUntil");
                if (snoozed.Length > 0)
                {
                    long sn;
                    if (!TryParseIso(snoozed, out sn)) sn = 0;
                    if (now < sn) continue;
                }
                else if (HasVal(ent, "firedAt")) continue;

                if (snoozed.Length == 0)
                {
                    long late = now - due;
                    if (late > CatchUpMs || (late > 60000 && (!catchUpEnabled || addedLate)))
                    {
                        ent["expiredAt"] = Iso(now);
                        changed = true;
                        continue;
                    }
                }

                long lateMs = Math.Max(0, now - due);
                string kind = snoozed.Length > 0 ? "snooze" : (lateMs > 60000 ? "catchup" : "due");
                ent.Remove("snoozedUntil");
                ent["firedAt"] = Iso(now);
                ent["kind"] = kind;

                nextEventId++;
                Dictionary<string, object> ev = new Dictionary<string, object>();
                ev["id"] = nextEventId;
                ev["key"] = key;
                ev["taskId"] = id;
                ev["title"] = Str(t, "title");
                ev["time"] = timeStr;
                ev["endTime"] = Str(t, "endTime");
                ev["date"] = dateStr;
                ev["note"] = Str(t, "note");
                ev["priority"] = LongVal(t, "priority");
                ev["dueAt"] = Iso(due);
                ev["firedAt"] = Iso(now);
                ev["lateMinutes"] = (long)Math.Round(lateMs / 60000.0, MidpointRounding.AwayFromZero);
                ev["kind"] = kind;
                runtimeEvents.Add(ev);
                if (runtimeEvents.Count > MaxRuntimeEvents)
                    runtimeEvents.RemoveRange(0, runtimeEvents.Count - MaxRuntimeEvents);
                fired.Add(ev);
                changed = true;
            }
            lastScanAt = Iso(now);
            if (changed)
            {
                SaveRuntimeLocked();
                if (toastEnabled)
                {
                    for (int i = 0; i < fired.Count; i++)
                        PendingToasts.Enqueue(new Dictionary<string, object>(fired[i]));
                }
            }
            return fired.Count > 0;
        }

        private static void ScanReminders()
        {
            if (!engineEnabled) return;
            lock (BackendLock) { ScanRemindersLocked(); }
        }

        private static void HandleWake(string source)
        {
            try
            {
                lock (BackendLock)
                {
                    lastWakeAt = Iso(NowMs());
                    Log("检测到唤醒（" + source + "），执行补检");
                    SaveRuntimeLocked();
                    ScanRemindersLocked();
                }
            }
            catch (Exception ex)
            {
                lastError = "唤醒补检失败：" + ex.Message;
                Log(lastError);
            }
        }

        private static void EngineTick(object state)
        {
            try
            {
                long real = RealNowMs();
                long prev = lastEngineTickReal;
                long gap = prev > 0 ? real - prev : 0;
                lastEngineTickReal = real;
                if (gap > 15000) HandleWake("时间跳变约 " + (gap / 1000) + " 秒");
                else ScanReminders();
            }
            catch (Exception ex)
            {
                lastError = "提醒扫描失败：" + ex.Message;
                Log(lastError);
            }
        }

        private static ApiResult ApplyReminderAction(Dictionary<string, object> body)
        {
            lock (BackendLock)
            {
                string key = body != null ? Str(body, "key") : "";
                string action = body != null ? Str(body, "action") : "";
                if (key.Length == 0) return ErrorResult(400, "缺少 key");
                object obj;
                if (!runtimeReminders.TryGetValue(key, out obj) || !(obj is Dictionary<string, object>))
                    return ErrorResult(404, "没有找到这条提醒的运行状态");
                Dictionary<string, object> ent = (Dictionary<string, object>)obj;
                string nowIso = Iso(NowMs());
                if (action == "snooze")
                {
                    long minutes = 10;
                    if (body.ContainsKey("minutes")) minutes = LongVal(body, "minutes");
                    if (minutes < 1) minutes = 1;
                    if (minutes > 1440) minutes = 1440;
                    ent["snoozedUntil"] = Iso(NowMs() + minutes * 60000);
                    ent["snoozeMinutes"] = minutes;
                    ent.Remove("dismissedAt");
                    ent.Remove("doneAt");
                }
                else if (action == "dismiss")
                {
                    ent["dismissedAt"] = nowIso;
                    ent.Remove("snoozedUntil");
                }
                else if (action == "done")
                {
                    ent["doneAt"] = nowIso;
                    ent["dismissedAt"] = nowIso;
                    ent.Remove("snoozedUntil");
                }
                else return ErrorResult(400, "未知 action");
                SaveRuntimeLocked();
                ScanRemindersLocked();
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["key"] = key;
                res["action"] = action;
                res["state"] = new Dictionary<string, object>(ent);
                ApiResult r = new ApiResult();
                r.Status = 200; r.Reason = "OK"; r.Body = res;
                return r;
            }
        }

        /* ------------------------------------------------------------------ *
         *  API 响应构造（供 HTTP 层调用）
         * ------------------------------------------------------------------ */

        private static ApiResult ErrorResult(int status, string message)
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = false;
            res["error"] = message ?? "";
            ApiResult r = new ApiResult();
            r.Status = status; r.Reason = status == 404 ? "Not Found" : status == 403 ? "Forbidden" : status == 409 ? "Conflict" : status == 405 ? "Method Not Allowed" : "Bad Request"; r.Body = res;
            return r;
        }

        private static ApiResult OkResult(Dictionary<string, object> body)
        {
            ApiResult r = new ApiResult();
            r.Status = 200; r.Reason = "OK"; r.Body = body;
            return r;
        }

        private static Dictionary<string, object> HealthResponse(bool autoStartEnabled, bool canAutoStart)
        {
            lock (BackendLock)
            {
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["app"] = "日序";
                res["backend"] = "desktop";
                res["version"] = AppVersion;
                res["dataDir"] = dataDir;
                res["backupDir"] = backupDir;
                res["keepBackups"] = backupKeep;
                res["autoStart"] = autoStartEnabled;
                res["canAutoStart"] = canAutoStart;
                res["canSystemNotify"] = true;
                res["engineEnabled"] = engineEnabled;
                res["startedAt"] = startedAtIso;
                res["now"] = Iso(NowMs());
                res["lastRevision"] = storeRevision;
                res["hasData"] = storeData != null;
                res["recoveryNotice"] = recoveryNotice;
                res["lastError"] = lastError;
                res["nextReminderAt"] = NextReminderAtLocked();
                res["lastEventId"] = nextEventId;
                res["testClock"] = fakeClock;
                return res;
            }
        }

        private static ApiResult StateGetResponse()
        {
            lock (BackendLock)
            {
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["exists"] = storeData != null;
                res["revision"] = storeRevision;
                res["savedAt"] = storeSavedAt;
                res["data"] = storeData;
                return OkResult(res);
            }
        }

        private static ApiResult SaveIncomingState(Dictionary<string, object> body)
        {
            try
            {
                Dictionary<string, object> data = CleanState(body);
                lock (BackendLock)
                {
                    if (!backendInitialized) return ErrorResult(500, "后端尚未初始化");
                    string hash = ComputeHash(data);
                    bool changed = storeData == null || hash != (storeHash ?? "");
                    storeData = data;
                    storeHash = hash;
                    storeRevision++;
                    storeSavedAt = Iso(NowMs());
                    Dictionary<string, object> toWrite = new Dictionary<string, object>(data);
                    toWrite["savedAt"] = storeSavedAt;
                    toWrite["revision"] = storeRevision;
                    try { AtomicWrite(stateFile, Json.Serialize(toWrite)); }
                    catch (Exception ex)
                    {
                        lastError = "写入本机数据镜像失败：" + ex.Message;
                        return ErrorResult(500, lastError);
                    }
                    lastError = "";
                    string backup = null;
                    if (changed)
                    {
                        try { backup = MaybeBackupLocked("auto"); }
                        catch (Exception ex) { lastError = "自动备份失败：" + ex.Message; Log(lastError); }
                    }
                    ScanRemindersLocked();
                    Dictionary<string, object> res = new Dictionary<string, object>();
                    res["ok"] = true;
                    res["revision"] = storeRevision;
                    res["savedAt"] = storeSavedAt;
                    res["changed"] = changed;
                    res["backup"] = backup;
                    res["nextReminderAt"] = NextReminderAtLocked();
                    res["lastEventId"] = nextEventId;
                    return OkResult(res);
                }
            }
            catch (Exception ex)
            {
                return ErrorResult(400, string.IsNullOrEmpty(ex.Message) ? "数据格式不正确" : ex.Message);
            }
        }

        private static ApiResult BackupsListResponse()
        {
            lock (BackendLock)
            {
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["keep"] = backupKeep;
                res["dir"] = backupDir;
                res["backups"] = ListBackups();
                return OkResult(res);
            }
        }

        private static ApiResult CreateBackupResponse(Dictionary<string, object> body)
        {
            lock (BackendLock)
            {
                if (storeData == null) return ErrorResult(409, "还没有可备份的数据");
                try
                {
                    string reason = body != null && Str(body, "reason") == "pre-restore" ? "pre-restore" : "manual";
                    string name = CreateBackupLocked(reason);
                    Dictionary<string, object> res = new Dictionary<string, object>();
                    res["ok"] = true;
                    res["name"] = name;
                    res["backups"] = ListBackups();
                    res["keep"] = backupKeep;
                    res["dir"] = backupDir;
                    return OkResult(res);
                }
                catch (Exception ex)
                {
                    return ErrorResult(500, "备份失败：" + ex.Message);
                }
            }
        }

        private static ApiResult EventsResponse(long after)
        {
            lock (BackendLock)
            {
                List<object> list = new List<object>();
                int pending = 0;
                for (int i = 0; i < runtimeEvents.Count; i++)
                {
                    Dictionary<string, object> e = runtimeEvents[i];
                    if (LongVal(e, "id") <= after) continue;
                    Dictionary<string, object> copy = new Dictionary<string, object>(e);
                    bool actionable = EventActionableLocked(e);
                    copy["actionable"] = actionable;
                    if (actionable) pending++;
                    list.Add(copy);
                }
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["now"] = Iso(NowMs());
                res["lastEventId"] = nextEventId;
                res["events"] = list.ToArray();
                res["nextReminderAt"] = NextReminderAtLocked();
                res["pending"] = pending;
                return OkResult(res);
            }
        }

        private static void StartBackend(string dataDirectory, string backupDirectory)
        {
            ConfigureBackend(dataDirectory, backupDirectory);
            lock (BackendLock) { LoadStoreLocked(); }
            Log("数据目录 " + dataDir);
            if (recoveryNotice.Length > 0) Log(recoveryNotice);
            // 首次同步前先扫描一次，进程重启/开机后立即补发错过的提醒
            ScanReminders();
            engineTimer = new Timer(EngineTick, null, 1000, 1000);
        }

        private static void StopBackend()
        {
            try { if (engineTimer != null) engineTimer.Dispose(); } catch (Exception) { }
            try { if (backupTimer != null) backupTimer.Dispose(); } catch (Exception) { }
            engineTimer = null;
            backupTimer = null;
            lock (BackendLock) { try { if (backendInitialized) SaveRuntimeLocked(); } catch (Exception) { } }
        }

        private static void DrainPendingToasts(TrayContext tray)
        {
            Dictionary<string, object> ev;
            while (PendingToasts.TryDequeue(out ev))
            {
                if (tray != null) tray.ShowReminderBalloon(ev);
            }
        }
    }
}
