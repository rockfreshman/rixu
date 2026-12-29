using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("日序 · 每日安排备忘录")]
[assembly: AssemblyProduct("日序")]
[assembly: AssemblyDescription("本地每日安排备忘录（Windows 桌面应用入口，内置本地服务、托盘守护与自动轮转备份）")]
[assembly: AssemblyCompany("日序")]
[assembly: AssemblyVersion("1.0.2.0")]
[assembly: AssemblyFileVersion("1.0.2.0")]

namespace RixuDesktop
{
    internal sealed class Asset
    {
        public byte[] Data;
        public string Mime;
    }

    internal static partial class Program
    {
        private const string AppVersion = "1.0.2";
        private const string Host = "127.0.0.1";
        private const int DefaultPort = 47821;
        // 把 exe 复制到桌面等其它位置时，优先沿用原项目目录里的数据（浏览器配置）
        // 可选：旧版/开发版数据目录的绝对路径（公开源码不写死本机路径；留空表示不启用）
        private const string OriginalAppDir = "";
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "Rixu";
        private const int MaxBodyBytes = 20 * 1024 * 1024;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr hObject, int dwMask, int dwFlags);
        private const int HandleFlagInherit = 1;

        private static readonly Dictionary<string, Asset> Assets = new Dictionary<string, Asset>(StringComparer.Ordinal);
        private static TcpListener listener;
        private static volatile bool running;
        private static string profileDir;
        private static string logFilePath;
        private static int port = DefaultPort;
        private static string appUrl = "http://127.0.0.1:47821/";
        private static bool backgroundMode;

        [STAThread]
        private static void Main(string[] args)
        {
            try
            {
                Run(args ?? new string[0]);
            }
            catch (Exception ex)
            {
                LogLine("FATAL " + ex.ToString());
                if (!backgroundMode)
                {
                    try
                    {
                        MessageBox.Show("日序启动失败：" + ex.Message, "日序 · 每日安排备忘录", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                    catch (Exception) { }
                }
            }
        }

        private static string Env(string name)
        {
            try { return Environment.GetEnvironmentVariable(name) ?? ""; } catch (Exception) { return ""; }
        }

        private static void LogLine(string message)
        {
            try
            {
                if (logFilePath == null)
                {
                    string envLog = Env("RIXU_LOG_FILE");
                    if (envLog.Length > 0)
                    {
                        logFilePath = envLog;
                        string parent = Path.GetDirectoryName(logFilePath);
                        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    }
                    else
                    {
                        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Rixu", "logs");
                        Directory.CreateDirectory(dir);
                        logFilePath = Path.Combine(dir, "desktop.log");
                    }
                }
                FileInfo info = new FileInfo(logFilePath);
                if (info.Exists && info.Length > 300000)
                {
                    try { File.Copy(logFilePath, logFilePath + ".old", true); } catch (Exception) { }
                    try { File.WriteAllText(logFilePath, ""); } catch (Exception) { }
                }
                File.AppendAllText(logFilePath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " [pid " + Process.GetCurrentProcess().Id + "] " + message + "\r\n");
            }
            catch (Exception) { }
        }

        /* ------------------------------------------------------------------ *
         *  开机自启（仅当前用户 HKCU\...\Run；不改系统目录，不需要管理员）
         * ------------------------------------------------------------------ */

        private static bool IsAutoStartEnabled()
        {
            if (registryDisabled) return false;
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    if (key == null) return false;
                    object value = key.GetValue(RunValueName);
                    return value is string && ((string)value).Length > 0;
                }
            }
            catch (Exception) { return false; }
        }

        private static void SetAutoStart(bool enabled)
        {
            if (registryDisabled) throw new InvalidOperationException("测试模式禁用注册表写入");
            RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true);
            if (key == null) key = Registry.CurrentUser.CreateSubKey(RunKeyPath);
            if (key == null) throw new InvalidOperationException("无法打开开机启动注册表项");
            using (key)
            {
                if (enabled)
                {
                    string command = "\"" + Application.ExecutablePath + "\" --background";
                    key.SetValue(RunValueName, command, RegistryValueKind.String);
                    LogLine("已开启开机自启：" + command);
                }
                else
                {
                    try { key.DeleteValue(RunValueName, false); } catch (Exception) { }
                    LogLine("已关闭开机自启");
                }
            }
        }

        /* ------------------------------------------------------------------ *
         *  启动
         * ------------------------------------------------------------------ */

        private static void Run(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--background" || args[i] == "--tray") backgroundMode = true;
            }

            int envPort;
            if (int.TryParse(Env("RIXU_PORT"), NumberStyles.Integer, CultureInfo.InvariantCulture, out envPort) && envPort >= 1 && envPort <= 65535)
                port = envPort;
            appUrl = "http://" + Host + ":" + port + "/";
            LogLine("start exe=" + Application.ExecutablePath + " port=" + port + (backgroundMode ? " background=true" : ""));

            string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
            string localProfile = Path.Combine(exeDir, ".profile");
            string originalProfile = OriginalAppDir.Length > 0 ? Path.Combine(OriginalAppDir, ".profile") : "";
            string installedProfile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Rixu", "profile");
            string envProfile = Env("RIXU_PROFILE_DIR");
            if (envProfile.Length > 0) profileDir = envProfile;
            else if (Directory.Exists(localProfile)) profileDir = localProfile;
            else if (originalProfile.Length > 0 && Directory.Exists(originalProfile)) profileDir = originalProfile;
            else profileDir = installedProfile;
            try { Directory.CreateDirectory(profileDir); } catch (Exception) { /* 浏览器稍后会创建 */ }
            LogLine("profileDir=" + profileDir);

            string dataDir = Env("RIXU_DATA_DIR");
            if (dataDir.Length == 0)
            {
                string parent = Path.GetDirectoryName(profileDir.TrimEnd('\\', '/'));
                if (string.IsNullOrEmpty(parent)) parent = profileDir;
                dataDir = Path.Combine(parent, "rixu-data");
            }
            string backupDir = Path.Combine(dataDir, "backups");

            string mutexName = Env("RIXU_MUTEX");
            if (mutexName.Length == 0) mutexName = @"Local\RixuDesktopInstance";
            bool createdNew = false;
            using (Mutex instanceMutex = new Mutex(true, mutexName, out createdNew))
            {
                try
                {
                    LogLine("instance mutex createdNew=" + createdNew);
                    if (!createdNew)
                    {
                        if (backgroundMode)
                        {
                            LogLine("another instance is running; background start exits silently");
                            return;
                        }
                        LogLine("another instance is running; waiting for its local service");
                        if (WaitForPing(9000))
                        {
                            LogLine("existing instance is ready; launch browser only");
                            LaunchBrowser();
                        }
                        else
                        {
                            LogLine("existing instance did not become ready within 9s");
                            MessageBox.Show(
                                "日序已经在运行或正在启动，请稍候再试。\n如果一直没有窗口，请在桌面右下角托盘找到日序图标并双击打开。",
                                "日序 · 每日安排备忘录", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }
                        return;
                    }

                    // 兼容旧版/Node：已有同一端口的日序服务时只开窗口，不抢端口
                    if (IsPingOk(800))
                    {
                        LogLine("existing compatible local service found; launch browser only");
                        if (!backgroundMode) LaunchBrowser();
                        return;
                    }

                    LogLine("loading embedded assets");
                    LoadAssets();
                    LogLine("assets loaded: " + Assets.Count);
                    if (!StartServer())
                    {
                        LogLine("StartServer failed; waiting up to 5s for a concurrently starting Rixu service");
                        if (WaitForPing(5000))
                        {
                            LogLine("compatible service became ready; launch browser only");
                            if (!backgroundMode) LaunchBrowser();
                            return;
                        }
                        LogLine("FAILED to bind port " + port);
                        if (!backgroundMode)
                        {
                            MessageBox.Show(
                                "日序无法启动本地服务：端口 " + port + " 被其他程序占用，或另一个日序正在启动。\n请先把占用该端口的程序关闭后再试；也可以继续使用桌面快捷方式打开已有窗口。",
                                "日序 · 每日安排备忘录", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        }
                        return;
                    }
                    LogLine("server started on port " + port);

                    StartBackend(dataDir, backupDir);
                    LogLine("backend started; engine=" + engineEnabled + " dataDir=" + dataDir);

                    if (!backgroundMode)
                    {
                        LaunchBrowser();
                        LogLine("browser launch requested; entering tray loop");
                    }
                    else
                    {
                        LogLine("background mode; entering tray loop without opening window");
                    }
                    try
                    {
                        Application.Run(new TrayContext());
                    }
                    finally
                    {
                        StopBackend();
                        StopServer();
                        LogLine("tray loop ended");
                    }
                }
                finally
                {
                    if (createdNew)
                    {
                        try { instanceMutex.ReleaseMutex(); } catch (Exception) { }
                    }
                }
            }
        }

        private static bool WaitForPing(int timeoutMs)
        {
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (true)
            {
                if (IsPingOk(700)) return true;
                if (DateTime.UtcNow >= deadline) return false;
                Thread.Sleep(180);
            }
        }

        private static bool IsPingOk(int timeoutMs)
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(appUrl + "__ping");
                request.Method = "GET";
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                request.Proxy = null;
                request.KeepAlive = false;
                using (WebResponse response = request.GetResponse())
                using (Stream stream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    return reader.ReadToEnd().IndexOf("rixu-ok", StringComparison.Ordinal) >= 0;
                }
            }
            catch (Exception ex)
            {
                LogLine("IsPingOk exception: " + ex.Message);
                return false;
            }
        }

        /* ------------------------------------------------------------------ *
         *  内嵌静态资源
         * ------------------------------------------------------------------ */

        private static void LoadAsset(string urlPath, string mime, string resourceName)
        {
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName))
            {
                if (stream == null) return;
                using (MemoryStream buffer = new MemoryStream())
                {
                    stream.CopyTo(buffer);
                    Asset asset = new Asset();
                    asset.Data = buffer.ToArray();
                    asset.Mime = mime;
                    Assets[urlPath] = asset;
                }
            }
        }

        private static void LoadAssets()
        {
            LoadAsset("/index.html", "text/html; charset=utf-8", "Rixu.index.html");
            LoadAsset("/styles.css", "text/css; charset=utf-8", "Rixu.styles.css");
            LoadAsset("/parser.js", "text/javascript; charset=utf-8", "Rixu.parser.js");
            LoadAsset("/app.js", "text/javascript; charset=utf-8", "Rixu.app.js");
            LoadAsset("/sw.js", "text/javascript; charset=utf-8", "Rixu.sw.js");
            LoadAsset("/manifest.webmanifest", "application/manifest+json; charset=utf-8", "Rixu.manifest.webmanifest");
            LoadAsset("/icons/favicon.svg", "image/svg+xml", "Rixu.icons.favicon.svg");
            LoadAsset("/icons/icon-192.png", "image/png", "Rixu.icons.icon-192.png");
            LoadAsset("/icons/icon-512.png", "image/png", "Rixu.icons.icon-512.png");
        }

        /* ------------------------------------------------------------------ *
         *  本地 HTTP 服务（只监听 127.0.0.1）
         * ------------------------------------------------------------------ */

        private static bool StartServer()
        {
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                // 关键：监听套接字必须不可继承。否则之后用 Process.Start 启动的 Edge/Chrome
                // 会继承这个句柄；即便日序退出/被强关，旧浏览器窗口仍占着端口（表现为新实例无法绑定 47821）。
                try
                {
                    if (!SetHandleInformation(listener.Server.Handle, HandleFlagInherit, 0))
                        LogLine("SetHandleInformation(non-inherit) failed: " + Marshal.GetLastWin32Error());
                }
                catch (Exception ex) { LogLine("SetHandleInformation exception: " + ex.Message); }
                listener.Start();
                running = true;
                Thread acceptThread = new Thread(AcceptLoop);
                acceptThread.IsBackground = true;
                acceptThread.Start();
                return true;
            }
            catch (Exception ex)
            {
                LogLine("StartServer exception: " + ex.Message);
                return false;
            }
        }

        private static void StopServer()
        {
            running = false;
            try { if (listener != null) listener.Stop(); } catch (Exception) { }
        }

        private static void AcceptLoop()
        {
            while (running)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleClient, client);
                }
                catch (SocketException)
                {
                    if (!running) break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (Exception)
                {
                    if (!running) break;
                }
            }
        }

        private static int FindHeaderEnd(byte[] data, int length)
        {
            for (int i = 0; i + 3 < length; i++)
            {
                if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10) return i;
            }
            return -1;
        }

        private static void HandleClient(object state)
        {
            TcpClient client = state as TcpClient;
            if (client == null) return;
            try
            {
                using (client)
                {
                    client.ReceiveTimeout = 6000;
                    client.SendTimeout = 10000;
                    NetworkStream stream = client.GetStream();
                    byte[] buffer = new byte[8192];
                    MemoryStream received = new MemoryStream();
                    int headerEnd = -1;
                    while (received.Length < 65536)
                    {
                        int read;
                        try { read = stream.Read(buffer, 0, buffer.Length); }
                        catch (Exception) { break; }
                        if (read <= 0) break;
                        received.Write(buffer, 0, read);
                        headerEnd = FindHeaderEnd(received.GetBuffer(), (int)received.Length);
                        if (headerEnd >= 0) break;
                    }
                    if (received.Length == 0 || headerEnd < 0) return;
                    byte[] raw = received.ToArray();
                    string headerText = Encoding.ASCII.GetString(raw, 0, headerEnd);
                    string[] lines = headerText.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                    if (lines.Length == 0) return;
                    string firstLine = lines[0].Trim();
                    string[] parts = firstLine.Split(' ');
                    if (parts.Length < 2) return;
                    string method = parts[0];
                    string target = parts.Length > 1 ? parts[1] : "/";
                    bool head = method == "HEAD";

                    Dictionary<string, string> headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    for (int i = 1; i < lines.Length; i++)
                    {
                        int colon = lines[i].IndexOf(':');
                        if (colon <= 0) continue;
                        string hk = lines[i].Substring(0, colon).Trim().ToLowerInvariant();
                        string hv = lines[i].Substring(colon + 1).Trim();
                        if (!headers.ContainsKey(hk)) headers[hk] = hv;
                        else headers[hk] = headers[hk] + "," + hv;
                    }

                    string rawPath = target;
                    string query = "";
                    int qi = rawPath.IndexOf('?');
                    if (qi >= 0) { query = rawPath.Substring(qi + 1); rawPath = rawPath.Substring(0, qi); }
                    int hash = rawPath.IndexOf('#');
                    if (hash >= 0) rawPath = rawPath.Substring(0, hash);
                    string path;
                    try { path = Uri.UnescapeDataString(rawPath); } catch (Exception) { path = rawPath; }

                    if (path == "/__ping")
                    {
                        WriteResponse(stream, 200, "OK", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("rixu-ok"), true, head);
                        return;
                    }

                    bool isApi = path.StartsWith("/__api/", StringComparison.Ordinal);
                    if (isApi)
                    {
                        int contentLength = 0;
                        string cl;
                        if (headers.TryGetValue("content-length", out cl)) int.TryParse(cl, NumberStyles.Integer, CultureInfo.InvariantCulture, out contentLength);
                        if (contentLength < 0) contentLength = 0;
                        if (contentLength > MaxBodyBytes)
                        {
                            ApiResult tooBig = ErrorResult(413, "请求内容太大");
                            WriteJson(stream, tooBig, false);
                            return;
                        }
                        string bodyText = "";
                        if (contentLength > 1024 * 1024 || method == "POST")
                        {
                            byte[] body = ReadRequestBody(stream, received, headerEnd + 4, contentLength);
                            if (contentLength > 0) bodyText = Encoding.UTF8.GetString(body);
                        }
                        HandleApi(stream, method, path, query, headers, bodyText);
                        return;
                    }

                    if (method != "GET" && !head)
                    {
                        WriteResponse(stream, 405, "Method Not Allowed", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Method Not Allowed"), false, false);
                        return;
                    }
                    if (path == "/") path = "/index.html";
                    Asset asset;
                    if (Assets.TryGetValue(path, out asset))
                    {
                        WriteResponse(stream, 200, "OK", asset.Mime, asset.Data, false, head);
                    }
                    else
                    {
                        WriteResponse(stream, 404, "Not Found", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Not Found"), false, head);
                    }
                }
            }
            catch (Exception) { /* 忽略单个连接错误 */ }
        }

        private static byte[] ReadRequestBody(NetworkStream stream, MemoryStream received, int bodyStart, int contentLength)
        {
            if (contentLength <= 0) return new byte[0];
            int already = (int)received.Length - bodyStart;
            if (already < 0) already = 0;
            if (already > contentLength) already = contentLength;
            MemoryStream body = new MemoryStream(contentLength);
            if (already > 0) body.Write(received.GetBuffer(), bodyStart, already);
            byte[] buffer = new byte[8192];
            while (body.Length < contentLength)
            {
                int need = (int)Math.Min(buffer.Length, contentLength - body.Length);
                int read = stream.Read(buffer, 0, need);
                if (read <= 0) break;
                body.Write(buffer, 0, read);
            }
            return body.ToArray();
        }

        private static bool IsAllowedLocalRequest(Dictionary<string, string> headers)
        {
            string hostHeader;
            if (headers.TryGetValue("host", out hostHeader) && hostHeader.Length > 0)
            {
                string h = hostHeader.ToLowerInvariant();
                if (h != "127.0.0.1:" + port && h != "localhost:" + port) return false;
            }
            string origin;
            if (headers.TryGetValue("origin", out origin) && origin.Length > 0)
            {
                string o = origin.ToLowerInvariant();
                if (o != "http://127.0.0.1:" + port && o != "http://localhost:" + port) return false;
            }
            return true;
        }

        private static string QueryParam(string query, string name)
        {
            if (string.IsNullOrEmpty(query)) return "";
            string[] pairs = query.Split('&');
            for (int i = 0; i < pairs.Length; i++)
            {
                int eq = pairs[i].IndexOf('=');
                string k = eq >= 0 ? pairs[i].Substring(0, eq) : pairs[i];
                if (k != name) continue;
                string v = eq >= 0 ? pairs[i].Substring(eq + 1) : "";
                try { return Uri.UnescapeDataString(v.Replace("+", " ")); } catch (Exception) { return v; }
            }
            return "";
        }

        private static void WriteJson(NetworkStream stream, ApiResult result, bool head)
        {
            string reason = result.Reason ?? "OK";
            byte[] body = Encoding.UTF8.GetBytes(Json.Serialize(result.Body ?? new Dictionary<string, object>()));
            WriteResponse(stream, result.Status, reason, "application/json; charset=utf-8", body, true, head);
        }

        private static void HandleApi(NetworkStream stream, string method, string path, string query, Dictionary<string, string> headers, string bodyText)
        {
            if (!IsAllowedLocalRequest(headers))
            {
                WriteJson(stream, ErrorResult(403, "只接受来自本机日序页面的请求"), false);
                return;
            }
            bool head = method == "HEAD";
            if (method == "GET" || head)
            {
                if (path == "/__api/health")
                {
                    bool canRegistry = !registryDisabled;
                    WriteJson(stream, OkResult(HealthResponse(canRegistry && IsAutoStartEnabled(), canRegistry)), head);
                    return;
                }
                if (path == "/__api/state") { WriteJson(stream, StateGetResponse(), head); return; }
                if (path == "/__api/backups") { WriteJson(stream, BackupsListResponse(), head); return; }
                if (path == "/__api/backups/item")
                {
                    string name = QueryParam(query, "name");
                    if (!BackupNameRe.IsMatch(name))
                    {
                        WriteJson(stream, ErrorResult(400, "备份文件名不正确"), false);
                        return;
                    }
                    try
                    {
                        string file = Path.Combine(backupDir, name);
                        if (!File.Exists(file))
                        {
                            WriteJson(stream, ErrorResult(404, "备份不存在或已轮转删除"), false);
                            return;
                        }
                        byte[] bytes = File.ReadAllBytes(file);
                        WriteResponse(stream, 200, "OK", "application/json; charset=utf-8", bytes, true, head);
                    }
                    catch (Exception)
                    {
                        WriteJson(stream, ErrorResult(404, "备份不存在或已轮转删除"), false);
                    }
                    return;
                }
                if (path == "/__api/reminder-events")
                {
                    long after = 0;
                    long.TryParse(QueryParam(query, "after"), NumberStyles.Integer, CultureInfo.InvariantCulture, out after);
                    WriteJson(stream, EventsResponse(after), head);
                    return;
                }
                WriteJson(stream, ErrorResult(404, "未知 API"), head);
                return;
            }
            if (method == "OPTIONS")
            {
                WriteResponse(stream, 405, "Method Not Allowed", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Method Not Allowed"), false, false);
                return;
            }
            if (method != "POST")
            {
                WriteJson(stream, ErrorResult(405, "Method Not Allowed"), false);
                return;
            }

            Dictionary<string, object> body = null;
            if (!string.IsNullOrEmpty(bodyText))
            {
                try { body = Json.Deserialize<Dictionary<string, object>>(bodyText); }
                catch (Exception)
                {
                    WriteJson(stream, ErrorResult(400, "请求内容不是有效的 JSON"), false);
                    return;
                }
                if (body == null)
                {
                    WriteJson(stream, ErrorResult(400, "请求内容不是有效的 JSON"), false);
                    return;
                }
            }

            if (path == "/__api/state") { WriteJson(stream, SaveIncomingState(body ?? new Dictionary<string, object>()), false); return; }
            if (path == "/__api/backups/create") { WriteJson(stream, CreateBackupResponse(body ?? new Dictionary<string, object>()), false); return; }
            if (path == "/__api/backups/open")
            {
                try
                {
                    Directory.CreateDirectory(backupDir);
                    ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", "\"" + backupDir + "\"");
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    Dictionary<string, object> ok = new Dictionary<string, object>();
                    ok["ok"] = true;
                    WriteJson(stream, OkResult(ok), false);
                }
                catch (Exception)
                {
                    WriteJson(stream, ErrorResult(400, "打开文件夹失败"), false);
                }
                return;
            }
            if (path == "/__api/reminders/action") { WriteJson(stream, ApplyReminderAction(body ?? new Dictionary<string, object>()), false); return; }
            if (path == "/__api/autostart")
            {
                if (registryDisabled)
                {
                    WriteJson(stream, ErrorResult(400, "测试模式禁用开机自启注册表写入"), false);
                    return;
                }
                try
                {
                    bool enabled = body != null && BoolVal(body, "enabled");
                    SetAutoStart(enabled);
                    Dictionary<string, object> ok = new Dictionary<string, object>();
                    ok["ok"] = true;
                    ok["enabled"] = IsAutoStartEnabled();
                    WriteJson(stream, OkResult(ok), false);
                }
                catch (Exception ex)
                {
                    WriteJson(stream, ErrorResult(400, "开机自启设置失败：" + ex.Message), false);
                }
                return;
            }
            WriteJson(stream, ErrorResult(404, "未知 API"), false);
        }

        private static void WriteResponse(NetworkStream stream, int status, string reason, string mime, byte[] body, bool noStore, bool head)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("HTTP/1.1 ").Append(status).Append(' ').Append(reason).Append("\r\n");
            sb.Append("Content-Type: ").Append(mime).Append("\r\n");
            sb.Append("Content-Length: ").Append(body.Length).Append("\r\n");
            sb.Append("Cache-Control: ").Append(noStore ? "no-store" : "no-cache").Append("\r\n");
            sb.Append("X-Content-Type-Options: nosniff\r\n");
            sb.Append("Connection: close\r\n\r\n");
            byte[] header = Encoding.ASCII.GetBytes(sb.ToString());
            stream.Write(header, 0, header.Length);
            if (!head && body.Length > 0) stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        /* ------------------------------------------------------------------ *
         *  浏览器窗口
         * ------------------------------------------------------------------ */

        private static string FindBrowser()
        {
            string programFiles = Environment.GetEnvironmentVariable("ProgramFiles") ?? "C:\\Program Files";
            string programFilesX86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "C:\\Program Files (x86)";
            string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? "";
            string[] candidates = new string[]
            {
                Path.Combine(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
                string.IsNullOrEmpty(localAppData) ? "" : Path.Combine(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
                string.IsNullOrEmpty(localAppData) ? "" : Path.Combine(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (!string.IsNullOrEmpty(candidates[i]) && File.Exists(candidates[i])) return candidates[i];
            }
            return null;
        }

        private static void LaunchBrowser()
        {
            string browser = FindBrowser();
            LogLine("browser=" + (browser ?? "(default browser)"));
            try
            {
                if (browser == null)
                {
                    Process.Start(appUrl);
                    return;
                }
                ProcessStartInfo info = new ProcessStartInfo();
                info.FileName = browser;
                info.UseShellExecute = false;
                info.Arguments = "--app=" + appUrl
                    + " --user-data-dir=\"" + profileDir + "\""
                    + " --no-first-run --no-default-browser-check"
                    + " --window-size=1280,880"
                    + " --disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2"
                    + " --disable-background-networking";
                Process.Start(info);
            }
            catch (Exception ex)
            {
                LogLine("LaunchBrowser exception: " + ex.Message);
                try { Process.Start(appUrl); } catch (Exception) { }
            }
        }

        private static string TrayTooltipText()
        {
            try
            {
                lock (BackendLock)
                {
                    string next = NextReminderAtLocked();
                    if (!string.IsNullOrEmpty(next))
                    {
                        long ms;
                        if (TryParseIso(next, out ms))
                        {
                            DateTime local = EpochUtc.AddMilliseconds(ms).ToLocalTime();
                            string suffix = local.Date == DateTime.Today ? "今天 " : local.ToString("MM-dd ", CultureInfo.InvariantCulture);
                            return "日序 · 下一条提醒 " + suffix + local.ToString("HH:mm", CultureInfo.InvariantCulture);
                        }
                    }
                }
            }
            catch (Exception) { }
            return "日序 · 每日安排备忘录";
        }

        /* ------------------------------------------------------------------ *
         *  托盘常驻（关窗不退出、系统通知、开机自启菜单）
         * ------------------------------------------------------------------ */

        internal sealed class TrayContext : ApplicationContext
        {
            private readonly NotifyIcon notify;
            private readonly ContextMenuStrip menu;
            private readonly ToolStripMenuItem autoStartItem;
            private readonly System.Windows.Forms.Timer uiTimer;
            private bool disposed;

            public TrayContext()
            {
                notify = new NotifyIcon();
                try
                {
                    Icon ico = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                    if (ico != null) notify.Icon = ico;
                }
                catch (Exception) { }
                if (notify.Icon == null) notify.Icon = SystemIcons.Application;
                notify.Text = "日序 · 每日安排备忘录";

                menu = new ContextMenuStrip();
                menu.Items.Add("打开主窗口", null, delegate(object sender, EventArgs e) { LaunchBrowser(); });
                autoStartItem = new ToolStripMenuItem("开机自动启动（登录后托盘常驻）");
                autoStartItem.Click += delegate(object sender, EventArgs e) { OnAutoStartMenuClicked(); };
                autoStartItem.Checked = IsAutoStartEnabled();
                menu.Items.Add(autoStartItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("退出日序", null, delegate(object sender, EventArgs e) { ExitApp(); });
                menu.Opening += delegate(object sender, System.ComponentModel.CancelEventArgs e)
                {
                    autoStartItem.Checked = IsAutoStartEnabled();
                };
                notify.ContextMenuStrip = menu;
                notify.DoubleClick += delegate(object sender, EventArgs e) { LaunchBrowser(); };
                notify.BalloonTipClicked += delegate(object sender, EventArgs e) { LaunchBrowser(); };
                notify.Visible = true;

                SystemEvents.PowerModeChanged += OnPowerModeChanged;

                uiTimer = new System.Windows.Forms.Timer();
                uiTimer.Interval = 500;
                uiTimer.Tick += delegate(object sender, EventArgs e) { OnUiTick(); };
                uiTimer.Start();
            }

            private void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
            {
                try
                {
                    if (e.Mode == PowerModes.Resume)
                    {
                        HandleWake("PowerModeChanged.Resume");
                    }
                    else if (e.Mode == PowerModes.Suspend)
                    {
                        lock (BackendLock) { SaveRuntimeLocked(); }
                    }
                }
                catch (Exception ex) { LogLine("电源事件处理失败：" + ex.Message); }
            }

            private void OnAutoStartMenuClicked()
            {
                bool target = autoStartItem.Checked;
                try
                {
                    SetAutoStart(target);
                }
                catch (Exception ex)
                {
                    autoStartItem.Checked = !target;
                    LogLine("切换开机自启失败：" + ex.Message);
                }
            }

            private void OnUiTick()
            {
                if (disposed) return;
                try
                {
                    DrainPendingToasts(this);
                    string text = TrayTooltipText();
                    if (text.Length > 63) text = text.Substring(0, 63);
                    if (!string.IsNullOrEmpty(text) && notify.Text != text) notify.Text = text;
                }
                catch (Exception) { /* 托盘刷新失败不影响提醒 */ }
            }

            public void ShowReminderBalloon(Dictionary<string, object> ev)
            {
                if (disposed) return;
                try
                {
                    string kind = Str(ev, "kind");
                    string title = kind == "catchup" ? "日序 · 到点提醒（补发）" : "日序 · 到点提醒";
                    StringBuilder body = new StringBuilder();
                    body.Append(Str(ev, "time")).Append("  ").Append(Str(ev, "title"));
                    string note = Str(ev, "note");
                    if (note.Length > 0)
                    {
                        string firstLine = note.Replace("\r", "").Split('\n')[0];
                        if (firstLine.Length > 80) firstLine = firstLine.Substring(0, 80) + "…";
                        body.Append("\n").Append(firstLine);
                    }
                    if (kind == "catchup") body.Append("\n原定时间已过，恢复后补发；打开日序可完成或稍后提醒。");
                    else if (kind == "snooze") body.Append("\n这是你稍后提醒的事项。");
                    string text = body.ToString();
                    if (text.Length > 250) text = text.Substring(0, 250) + "…";
                    notify.ShowBalloonTip(9000, title, text, ToolTipIcon.Info);
                }
                catch (Exception ex) { LogLine("显示托盘通知失败：" + ex.Message); }
            }

            private void ExitApp()
            {
                if (disposed) return;
                disposed = true;
                try { SystemEvents.PowerModeChanged -= OnPowerModeChanged; } catch (Exception) { }
                try { uiTimer.Stop(); uiTimer.Dispose(); } catch (Exception) { }
                try { notify.Visible = false; notify.Dispose(); } catch (Exception) { }
                try { menu.Dispose(); } catch (Exception) { }
                try { StopBackend(); } catch (Exception) { }
                try { StopServer(); } catch (Exception) { }
                ExitThread();
            }
        }
    }
}
