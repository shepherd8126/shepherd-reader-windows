using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace ShepherdReader
{
    // In-process engine: serves the UI, a read-only content API and the library index over a
    // loopback TcpListener (127.0.0.1 only). Same shape as Shepherd PDF's LocalServer - a plain
    // loopback socket needs no admin rights or URL reservation, unlike HttpListener/http.sys - with
    // the content API widened from "one PDF" to a library of PDF, EPUB and comic archives.
    class LocalServer
    {
        readonly string appDir, publicDir, libDir, dataDir;
        readonly string settingsPath, statePath, runningPath, annotDir, coverDir, pageCacheDir;
        // The book the page opens as it comes up. Set as the app starts, and by a file sent before the page has asked for its books.
        string initialFile;
        bool pageCame;
        readonly object startGate = new object();
        readonly Library library;

        readonly HashSet<string> extraAllowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        readonly object allowLock = new object();

        TcpListener listener;
        int port;

        public event Action<string> OpenFile;   // absolute path requested by another instance
        public event Action Focus;
        public int Port { get { return port; } }
        public Library Books { get { return library; } }

        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        static readonly Dictionary<string, string> StaticTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".html", "text/html; charset=utf-8" }, { ".js", "text/javascript; charset=utf-8" },
            { ".mjs", "text/javascript; charset=utf-8" }, { ".css", "text/css; charset=utf-8" },
            { ".json", "application/json; charset=utf-8" }, { ".svg", "image/svg+xml" },
            { ".woff2", "font/woff2" }, { ".woff", "font/woff" }, { ".ico", "image/x-icon" },
            { ".png", "image/png" }, { ".jpg", "image/jpeg" }, { ".gif", "image/gif" },
            { ".webmanifest", "application/manifest+json" }, { ".map", "application/json" },
        };

        public LocalServer(string initialFile, string dataDirectory)
        {
            appDir = Program.AppDir.TrimEnd('\\');
            publicDir = Path.Combine(appDir, "public");
            libDir = Path.Combine(appDir, "lib");
            dataDir = dataDirectory;

            settingsPath = Path.Combine(dataDir, "settings.json");
            statePath = Path.Combine(dataDir, "session.json");
            runningPath = Path.Combine(dataDir, "running.json");
            annotDir = Path.Combine(dataDir, "annotations");
            coverDir = Path.Combine(dataDir, "covers");
            pageCacheDir = Path.Combine(dataDir, "pagecache");
            try { Directory.CreateDirectory(annotDir); Directory.CreateDirectory(coverDir); Directory.CreateDirectory(pageCacheDir); } catch { }

            library = new Library(dataDir);
            if (!string.IsNullOrEmpty(initialFile) && File.Exists(initialFile) && Book.TypeFromPath(initialFile) != BookType.Unknown)
            {
                this.initialFile = initialFile;
                AllowFileDir(initialFile);
                // A file from outside the library is not one of its books yet, and the page is told of books only.
                if (library.ByPath(initialFile) == null) { library.AddStandalone(initialFile); library.Save(); }
            }
        }

        // ---------------- lifecycle ----------------

        public int Start()
        {
            foreach (int p in new[] { 7741, 7742, 7743, 7744, 7745 }) { if (TryListen(p)) { port = p; break; } }
            if (listener == null) { listener = new TcpListener(IPAddress.Loopback, 0); listener.Start(); port = ((IPEndPoint)listener.LocalEndpoint).Port; }
            WriteRunning();
            Thread t = new Thread(AcceptLoop); t.IsBackground = true; t.Start();
            return port;
        }

        bool TryListen(int p)
        {
            try { TcpListener l = new TcpListener(IPAddress.Loopback, p); l.Start(); listener = l; return true; }
            catch { return false; }
        }

        public void Stop()
        {
            try { library.Save(); } catch { }
            CloseAllSessions();
            try { if (listener != null) listener.Stop(); } catch { }
            try
            {
                if (File.Exists(runningPath))
                {
                    Match m = Regex.Match(File.ReadAllText(runningPath), "\"port\"\\s*:\\s*(\\d+)");
                    if (m.Success && int.Parse(m.Groups[1].Value) == port) File.Delete(runningPath);
                }
            }
            catch { }
        }

        void WriteRunning()
        {
            try
            {
                File.WriteAllText(runningPath, "{\"port\":" + port + ",\"pid\":" +
                    System.Diagnostics.Process.GetCurrentProcess().Id + ",\"started\":" +
                    (long)(DateTime.UtcNow - Epoch).TotalMilliseconds + "}");
            }
            catch { }
        }

        void AcceptLoop()
        {
            while (true)
            {
                TcpClient c;
                try { c = listener.AcceptTcpClient(); }
                catch { break; }
                ThreadPool.QueueUserWorkItem(delegate { Handle(c); });
            }
        }

        // ---------------- HTTP plumbing ----------------

        void Handle(TcpClient client)
        {
            try
            {
                using (client)
                {
                    client.ReceiveTimeout = 30000; client.SendTimeout = 60000;
                    NetworkStream ns = client.GetStream();
                    MemoryStream buf = new MemoryStream();
                    byte[] tmp = new byte[8192];
                    int headerEnd = -1;
                    while (headerEnd < 0)
                    {
                        int n = ns.Read(tmp, 0, tmp.Length);
                        if (n <= 0) return;
                        buf.Write(tmp, 0, n);
                        headerEnd = FindHeaderEnd(buf.GetBuffer(), (int)buf.Length);
                        if (buf.Length > 8L * 1024 * 1024) return;   // header flood guard
                    }
                    byte[] all = buf.GetBuffer(); int total = (int)buf.Length;
                    string header = Encoding.ASCII.GetString(all, 0, headerEnd);
                    string[] lines = header.Split(new[] { "\r\n" }, StringSplitOptions.None);
                    string[] rl = lines[0].Split(' ');
                    if (rl.Length < 2) { WriteStatus(ns, 400, "Bad request"); return; }
                    string method = rl[0].ToUpperInvariant();
                    string rawTarget = rl[1];

                    long contentLength = 0; string rangeHeader = null;
                    string host = null, origin = null, site = null;
                    for (int i = 1; i < lines.Length; i++)
                    {
                        int c = lines[i].IndexOf(':'); if (c <= 0) continue;
                        string hn = lines[i].Substring(0, c).Trim(), hv = lines[i].Substring(c + 1).Trim();
                        if (hn.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) { if (!long.TryParse(hv, out contentLength) || contentLength < 0) { WriteStatus(ns, 400, "Bad request"); return; } }
                        else if (hn.Equals("Range", StringComparison.OrdinalIgnoreCase)) rangeHeader = hv;
                        else if (hn.Equals("Host", StringComparison.OrdinalIgnoreCase)) host = hv;
                        else if (hn.Equals("Origin", StringComparison.OrdinalIgnoreCase)) origin = hv;
                        else if (hn.Equals("Sec-Fetch-Site", StringComparison.OrdinalIgnoreCase)) site = hv;
                    }
                    if (!OwnRequest(host, origin, site, port)) { WriteStatus(ns, 403, "Forbidden"); return; }

                    int bodyStart = headerEnd + 4;
                    byte[] body = new byte[0];
                    // A body too long to take, or one that stopped arriving, is refused. Both used to be stored: the first as
                    // nothing, the second as the part that came with zeros after it.
                    if (contentLength > 96 * 1024 * 1024) { WriteStatus(ns, 413, "Too large"); return; }
                    if (contentLength > 0)
                    {
                        body = new byte[contentLength];
                        int have = (int)Math.Min(total - bodyStart, contentLength);
                        if (have > 0) Array.Copy(all, bodyStart, body, 0, have);
                        int off = have;
                        while (off < contentLength) { int n = ns.Read(body, off, (int)contentLength - off); if (n <= 0) return; off += n; }
                    }
                    Route(ns, method, rawTarget, body, rangeHeader);
                }
            }
            catch { }
        }

        static int FindHeaderEnd(byte[] b, int len)
        {
            for (int i = 0; i + 3 < len; i++) if (b[i] == 13 && b[i + 1] == 10 && b[i + 2] == 13 && b[i + 3] == 10) return i;
            return -1;
        }

        /* ---- who is asking ----
         * The loopback interface is not private. Every page open in the user's ordinary browser can send a request to
         * 127.0.0.1, and this engine used to answer all of them: a web page could add or drop a folder, open a file or
         * write over the saved session, because a plain POST needs nobody's permission to be SENT, only to be read. And a
         * site whose name is pointed at 127.0.0.1 after it loads (DNS rebinding) could read the documents too, since the
         * browser then takes this engine for the site itself.
         *
         * A browser says who is asking in three headers that a page cannot forge:
         *   Host            the name the page used. Anything but this machine's own is a rebound name, and none is nobody.
         *   Origin          the asking page, on every POST. Anything but this engine's own page is somebody else.
         *   Sec-Fetch-Site  the same for a plain GET (a picture, a script). "same-site" is refused with the rest: another
         *                   program's page on another port of 127.0.0.1 is the same SITE as this one.
         * A Host and nothing else is not a browser: it is the app started a second time, handing over a file. A program that
         * can run here can already read the disk, so there is nothing to defend in that direction. */
        internal static bool OwnRequest(string host, string origin, string site, int port)
        {
            string a = "127.0.0.1:" + port, b = "localhost:" + port;
            if (host == null || !(host.Equals(a, StringComparison.OrdinalIgnoreCase) || host.Equals(b, StringComparison.OrdinalIgnoreCase))) return false;
            if (origin != null && !origin.Equals("http://" + a, StringComparison.OrdinalIgnoreCase) && !origin.Equals("http://" + b, StringComparison.OrdinalIgnoreCase)) return false;
            // Not even the start page is for another site's link: the site could open it, steer the window away, and the page's
            // own save on leaving would put an empty session over the kept one. A bookmark or a typed address says "none".
            return site == null || site.Equals("same-origin", StringComparison.OrdinalIgnoreCase) || site.Equals("none", StringComparison.OrdinalIgnoreCase);
        }

        // ---------------- routing ----------------

        void Route(NetworkStream ns, string method, string rawTarget, byte[] body, string rangeHeader)
        {
            string pathPart = rawTarget, query = "";
            int q = rawTarget.IndexOf('?');
            if (q >= 0) { pathPart = rawTarget.Substring(0, q); query = rawTarget.Substring(q + 1); }
            string pathname;
            try { pathname = Uri.UnescapeDataString(pathPart); } catch { pathname = pathPart; }

            aFile = pathname.StartsWith("/api/", StringComparison.OrdinalIgnoreCase);
            string qid = GetQuery(query, "id");
            string qpath = GetQuery(query, "path");
            bool write = method == "POST" || method == "PUT" || method == "PATCH";

            // What changes something is asked for with a POST. A document shown in the app can name an address of this engine as
            // its picture, and the browser sends that from the app's own page: a picture is a GET, so a GET changes nothing.
            if (method != "POST" && (pathname == "/api/focus" || pathname == "/api/open" || pathname == "/api/addroot" || pathname == "/api/removeroot")) { WriteStatus(ns, 405, "Method not allowed"); return; }

            switch (pathname)
            {
                case "/api/ping": WriteStatus(ns, 204, "No Content"); return;
                case "/api/focus": if (Focus != null) Focus(); WriteStatus(ns, 204, "No Content"); return;
            }

            if (pathname == "/api/open")
            {
                if (string.IsNullOrEmpty(qpath) || !File.Exists(qpath)) { WriteStatus(ns, 400, "bad path"); return; }
                string full;
                try { full = Path.GetFullPath(qpath); } catch { WriteStatus(ns, 400, "bad path"); return; }
                if (Book.TypeFromPath(full) == BookType.Unknown) { WriteStatus(ns, 415, "unsupported type"); return; }
                AllowFileDir(full);
                Book b = library.ByPath(full) ?? library.AddStandalone(full);
                library.Save();
                // Before the page is there nobody hears OpenFile: the file waits, and the page opens it as it comes up.
                lock (startGate) { if (!pageCame) initialFile = full; }
                if (OpenFile != null) OpenFile(full);
                WriteJson(ns, "{\"ok\":true,\"id\":" + Json.Str(b == null ? "" : b.Id) + "}");
                return;
            }

            // ---- library ----

            if (pathname == "/api/library" && method == "GET")
            {
                string ini = "null", first;
                lock (startGate) { pageCame = true; first = initialFile; }
                if (!string.IsNullOrEmpty(first))
                {
                    Book ib = library.ByPath(first);
                    if (ib != null) ini = Json.Str(ib.Id);
                }
                string json = library.LibraryJson();
                // splice in the first book without re-serializing the whole index
                json = json.Substring(0, json.Length - 1) + ",\"initialId\":" + ini +
                       ",\"rarAvailable\":" + (Unpacker.RarTool != null ? "true" : "false") + "}";
                WriteJson(ns, json);
                return;
            }

            if (pathname == "/api/scan" && write)
            {
                ScanResult r = library.Scan();
                WriteJson(ns, Json.Write(r.ToJson()));
                return;
            }

            if (pathname == "/api/addroot" && write)
            {
                bool rec = GetQuery(query, "recursive") != "0";
                if (!library.AddRoot(qpath ?? "", rec)) { WriteStatus(ns, 400, "bad folder"); return; }
                library.Save();
                WriteJson(ns, "{\"ok\":true}");
                return;
            }

            if (pathname == "/api/removeroot" && write)
            {
                library.RemoveRoot(qpath ?? "");
                library.Save();
                WriteJson(ns, "{\"ok\":true}");
                return;
            }

            if (pathname == "/api/book" && write)
            {
                object patch = Json.TryParse(Encoding.UTF8.GetString(body));
                if (patch == null) { WriteStatus(ns, 400, "bad json"); return; }
                if (!library.UpdateBook(qid, patch)) { WriteStatus(ns, 404, "no such book"); return; }
                // Hottest path in the app - a reading position patch every ~700ms. Coalesce
                // instead of rewriting the entire index each time; Stop() flushes.
                library.SaveSoon();
                WriteStatus(ns, 204, "No Content");
                return;
            }

            if (pathname == "/api/book/opened" && write)
            {
                library.MarkOpened(qid);
                library.SaveSoon();
                WriteStatus(ns, 204, "No Content");
                return;
            }

            if (pathname == "/api/book/forget" && write)
            {
                CloseSession(qid);
                library.Forget(qid);
                library.Save();
                WriteStatus(ns, 204, "No Content");
                return;
            }

            if (pathname == "/api/series" && method == "GET")
            {
                Book b = library.ById(qid);
                if (b == null) { WriteStatus(ns, 404, "no such book"); return; }
                Book[] sibs = library.SeriesSiblings(b);
                StringBuilder sb = new StringBuilder("{\"books\":[");
                for (int i = 0; i < sibs.Length; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append("{\"id\":").Append(Json.Str(sibs[i].Id))
                      .Append(",\"title\":").Append(Json.Str(sibs[i].Title))
                      .Append(",\"index\":").Append(sibs[i].SeriesIndex).Append('}');
                }
                sb.Append("],\"current\":").Append(Array.FindIndex(sibs, x => x.Id == b.Id)).Append('}');
                WriteJson(ns, sb.ToString());
                return;
            }

            // ---- shelves ----

            if (pathname == "/api/shelf" && write)
            {
                object o = Json.TryParse(Encoding.UTF8.GetString(body));
                string sid = Json.GetStr(o, "id", null);
                if (string.IsNullOrEmpty(sid))
                {
                    Shelf s = library.CreateShelf(Json.GetStr(o, "name", ""), Json.GetStr(o, "parentId", null), Json.GetStr(o, "color", null));
                    library.Save();
                    WriteJson(ns, Json.Write(s.ToJson()));
                }
                else
                {
                    if (!library.UpdateShelf(sid, o)) { WriteStatus(ns, 404, "no such shelf"); return; }
                    library.Save();
                    WriteStatus(ns, 204, "No Content");
                }
                return;
            }

            if (pathname == "/api/shelf/delete" && write)
            {
                library.DeleteShelf(GetQuery(query, "sid"));
                library.Save();
                WriteStatus(ns, 204, "No Content");
                return;
            }

            // ---- settings (globals; per-book overrides live on the book record) ----

            if (pathname == "/api/settings" && method == "GET")
            {
                string s = "{}";
                try { if (File.Exists(settingsPath)) s = File.ReadAllText(settingsPath, Encoding.UTF8); } catch { }
                if (Json.TryParse(s) == null) s = "{}";
                WriteJson(ns, s);
                return;
            }
            if (pathname == "/api/settings" && write)
            {
                string b = Encoding.UTF8.GetString(body).Trim();
                if (Json.TryParse(b) == null) { WriteStatus(ns, 400, "bad json"); return; }
                try { WriteAtomic(settingsPath, b); WriteStatus(ns, 204, "No Content"); }
                catch { WriteStatus(ns, 500, "write failed"); }
                return;
            }

            // ---- session (window/tab state, same contract as the sibling apps) ----

            if (pathname == "/api/state" && method == "GET")
            {
                string s = "{}";
                try { if (File.Exists(statePath)) s = File.ReadAllText(statePath, Encoding.UTF8); } catch { }
                WriteJson(ns, s);
                return;
            }
            if (pathname == "/api/state" && write)
            {
                string b = Encoding.UTF8.GetString(body).Trim();
                if (b.Length > 0 && (b[0] == '{' || b[0] == '[')) { try { WriteAtomic(statePath, b); WriteStatus(ns, 204, "No Content"); } catch { WriteStatus(ns, 500, "err"); } }
                else WriteStatus(ns, 400, "bad json");
                return;
            }

            // ---- annotations: highlights, notes, bookmarks. One file per book. No cap. ----

            if (pathname == "/api/annots")
            {
                if (string.IsNullOrEmpty(qid) || !SafeId(qid)) { WriteStatus(ns, 400, "bad id"); return; }
                string f = Path.Combine(annotDir, qid + ".json");
                if (method == "GET")
                {
                    string s = "{\"highlights\":[],\"notes\":[],\"bookmarks\":[]}";
                    try { if (File.Exists(f)) s = File.ReadAllText(f, Encoding.UTF8); } catch { }
                    WriteJson(ns, s);
                    return;
                }
                if (write)
                {
                    string b = Encoding.UTF8.GetString(body).Trim();
                    if (Json.TryParse(b) == null) { WriteStatus(ns, 400, "bad json"); return; }
                    try { WriteAtomic(f, b); WriteStatus(ns, 204, "No Content"); }
                    catch { WriteStatus(ns, 500, "write failed"); }
                    return;
                }
            }

            // ---- content ----

            if (pathname == "/api/pdf")
            {
                Book b = library.ById(qid);
                if (b == null || b.Type != BookType.Pdf) { WriteStatus(ns, 404, "not a pdf"); return; }
                if (!Allowed(b.Path)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeRanged(ns, b.Path, "application/pdf", rangeHeader);
                return;
            }

            if (pathname == "/api/comic")
            {
                Book b = library.ById(qid);
                if (b == null) { WriteStatus(ns, 404, "no such book"); return; }
                if (!Allowed(b.Path)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ComicSource cs = GetComic(b);
                if (cs == null || cs.Error != null)
                {
                    WriteJson(ns, "{\"error\":" + Json.Str(cs == null ? "could not open" : cs.Error) + "}");
                    return;
                }
                if (b.Pages != cs.PageCount)
                {
                    Dictionary<string, object> patch = new Dictionary<string, object>(StringComparer.Ordinal);
                    patch["pages"] = (double)cs.PageCount;
                    library.UpdateBook(b.Id, patch);
                    library.Save();
                }
                WriteJson(ns, "{\"count\":" + cs.PageCount + ",\"cached\":" + (cs.FromCache ? "true" : "false") + ",\"pages\":" + cs.PagesJson() + "}");
                return;
            }

            if (pathname == "/api/page")
            {
                Book b = library.ById(qid);
                if (b == null) { WriteStatus(ns, 404, "no such book"); return; }
                if (!Allowed(b.Path)) { WriteStatus(ns, 403, "Forbidden"); return; }
                int idx;
                if (!int.TryParse(GetQuery(query, "i") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out idx)) { WriteStatus(ns, 400, "bad index"); return; }
                ComicSource cs = GetComic(b);
                if (cs == null || cs.Error != null) { WriteStatus(ns, 500, "archive error"); return; }
                string ct;
                byte[] data = cs.Read(idx, out ct);
                if (data == null) { WriteStatus(ns, 404, "no such page"); return; }
                WriteResponse(ns, 200, "OK", ct, data, "public, max-age=31536000, immutable");
                return;
            }

            if (pathname == "/api/epub")
            {
                Book b = library.ById(qid);
                if (b == null || b.Type != BookType.Epub) { WriteStatus(ns, 404, "not an epub"); return; }
                if (!Allowed(b.Path)) { WriteStatus(ns, 403, "Forbidden"); return; }
                EpubSource es = GetEpub(b);
                if (es == null || es.Error != null)
                {
                    WriteJson(ns, "{\"error\":" + Json.Str(es == null ? "could not open" : es.Error) + "}");
                    return;
                }
                if (b.Pages != es.Spine.Count)
                {
                    Dictionary<string, object> patch = new Dictionary<string, object>(StringComparer.Ordinal);
                    patch["pages"] = (double)es.Spine.Count;
                    if (!string.IsNullOrEmpty(es.Author) && string.IsNullOrEmpty(b.Author)) patch["author"] = es.Author;
                    if (!string.IsNullOrEmpty(es.Series) && string.IsNullOrEmpty(b.Series)) patch["series"] = es.Series;
                    library.UpdateBook(b.Id, patch);
                    library.Save();
                }
                WriteJson(ns, es.ManifestJson());
                return;
            }

            if (pathname == "/api/epubres")
            {
                Book b = library.ById(qid);
                if (b == null || b.Type != BookType.Epub) { WriteStatus(ns, 404, "not an epub"); return; }
                if (!Allowed(b.Path)) { WriteStatus(ns, 403, "Forbidden"); return; }
                string href = GetQuery(query, "href");
                if (string.IsNullOrEmpty(href)) { WriteStatus(ns, 400, "no href"); return; }
                EpubSource es = GetEpub(b);
                if (es == null || es.Error != null) { WriteStatus(ns, 500, "epub error"); return; }
                byte[] data = es.ReadBytes(href);
                if (data == null) { WriteStatus(ns, 404, "no such resource"); return; }
                WriteResponse(ns, 200, "OK", es.ContentTypeOf(href), data, "public, max-age=31536000, immutable");
                return;
            }

            // Covers. Archives and EPUBs can be decoded here; PDF pages cannot (no rasterizer in
            // this process), so the viewer renders page 1 with PDF.js and POSTs the PNG back.
            if (pathname == "/api/cover")
            {
                if (string.IsNullOrEmpty(qid) || !SafeId(qid)) { WriteStatus(ns, 400, "bad id"); return; }
                string cached = Path.Combine(coverDir, qid + ".png");
                string cachedJpg = Path.Combine(coverDir, qid + ".jpg");

                if (write)
                {
                    if (body == null || body.Length < 64) { WriteStatus(ns, 400, "empty"); return; }
                    try
                    {
                        File.WriteAllBytes(cached, body);
                        Dictionary<string, object> patch = new Dictionary<string, object>(StringComparer.Ordinal);
                        patch["hasCover"] = true;
                        string col = GetQuery(query, "color");
                        if (!string.IsNullOrEmpty(col) && Regex.IsMatch(col, "^#[0-9a-fA-F]{6}$")) patch["color"] = col;
                        library.UpdateBook(qid, patch);
                        library.Save();
                        WriteStatus(ns, 204, "No Content");
                    }
                    catch { WriteStatus(ns, 500, "write failed"); }
                    return;
                }

                if (File.Exists(cached)) { ServeFile(ns, cached, "image/png", "public, max-age=86400"); return; }
                if (File.Exists(cachedJpg)) { ServeFile(ns, cachedJpg, "image/jpeg", "public, max-age=86400"); return; }

                Book cb = library.ById(qid);
                if (cb == null || !Allowed(cb.Path)) { WriteStatus(ns, 404, "no cover"); return; }
                byte[] img = null; string ict = "image/jpeg";
                try
                {
                    if (cb.Type == BookType.Epub)
                    {
                        EpubSource es = GetEpub(cb);
                        if (es != null && es.Error == null && es.CoverHref != null)
                        {
                            img = es.ReadBytes(es.CoverHref);
                            if (img != null) ict = es.ContentTypeOf(es.CoverHref);
                        }
                    }
                    else if (cb.Type == BookType.Cbz || cb.Type == BookType.Cbr || cb.Type == BookType.Cb7)
                    {
                        ComicSource cs = GetComic(cb);
                        if (cs != null && cs.Error == null && cs.PageCount > 0) img = cs.Read(0, out ict);
                    }
                }
                catch { }
                if (img == null) { WriteStatus(ns, 404, "no cover"); return; }
                try
                {
                    File.WriteAllBytes(cachedJpg, img);
                    Dictionary<string, object> patch = new Dictionary<string, object>(StringComparer.Ordinal);
                    patch["hasCover"] = true;
                    library.UpdateBook(qid, patch);
                    library.Save();
                }
                catch { }
                WriteResponse(ns, 200, "OK", ict, img, "public, max-age=86400");
                return;
            }

            if (pathname == "/api/raw")
            {
                if (string.IsNullOrEmpty(qpath) || !Allowed(qpath)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeFile(ns, qpath, Media.Of(qpath), "public, max-age=3600");
                return;
            }

            if (pathname == "/api/reveal" && write)
            {
                Book b = library.ById(qid);
                string target = b != null ? b.Path : qpath;
                if (string.IsNullOrEmpty(target) || !Allowed(target)) { WriteStatus(ns, 403, "Forbidden"); return; }
                try
                {
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", "/select,\"" + Path.GetFullPath(target) + "\"") { UseShellExecute = true });
                    WriteStatus(ns, 204, "No Content");
                }
                catch { WriteStatus(ns, 500, "failed"); }
                return;
            }

            // ---- static assets ----

            string rootAsset = RootAsset(pathname);
            if (rootAsset != null) { ServeFile(ns, Path.Combine(appDir, rootAsset), TypeOf(rootAsset), "no-cache"); return; }
            if (pathname == "/" || pathname == "/index.html") { ServeFile(ns, Path.Combine(publicDir, "index.html"), StaticTypes[".html"], "no-cache"); return; }
            if (pathname.StartsWith("/lib/", StringComparison.Ordinal))
            {
                string target = Path.Combine(libDir, pathname.Substring(5).Replace('/', '\\'));
                if (!Library.IsInside(target, libDir)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeFile(ns, target, TypeOf(target), "public, max-age=604800");
                return;
            }
            if (pathname.StartsWith("/public/", StringComparison.Ordinal) || pathname == "/app.js" || pathname == "/app.css" || pathname == "/update-banner.js")
            {
                string rel = pathname.StartsWith("/public/", StringComparison.Ordinal) ? pathname.Substring(8) : pathname.Substring(1);
                string target = Path.Combine(publicDir, rel.Replace('/', '\\'));
                if (!Library.IsInside(target, publicDir)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeFile(ns, target, TypeOf(target), "no-cache");
                return;
            }

            WriteStatus(ns, 404, "Not found");
        }

        static string RootAsset(string pathname)
        {
            switch (pathname)
            {
                case "/favicon.ico": return "app.ico";
                case "/icon.png": return "icon-256.png";
                case "/icon-192.png": return "icon-192.png";
                case "/icon-512.png": return "icon-512.png";
                case "/icon.svg": return "icon.svg";
                case "/manifest.webmanifest": return "manifest.webmanifest";
            }
            return null;
        }

        static string TypeOf(string p) { string t; return StaticTypes.TryGetValue(Path.GetExtension(p), out t) ? t : "application/octet-stream"; }

        static bool SafeId(string id)
        {
            // ids are GUIDs; refuse anything that could escape the data directory
            return Regex.IsMatch(id, "^[0-9a-fA-F-]{8,64}$");
        }

        // ---------------- open-book session cache ----------------
        //
        // Reopening a 400 MB archive or EPUB on every page request would make scrolling crawl. Open
        // sources are held per book and evicted LRU, so a page fetch is a seek + inflate.

        const int MaxSessions = 4;
        readonly Dictionary<string, ComicSource> comics = new Dictionary<string, ComicSource>(StringComparer.Ordinal);
        readonly Dictionary<string, EpubSource> epubs = new Dictionary<string, EpubSource>(StringComparer.Ordinal);
        readonly List<string> lru = new List<string>();
        readonly object sessionLock = new object();

        void TouchSession(string id)
        {
            lru.Remove(id);
            lru.Add(id);
            while (lru.Count > MaxSessions)
            {
                string victim = lru[0];
                lru.RemoveAt(0);
                DisposeSession(victim);
            }
        }

        void DisposeSession(string id)
        {
            ComicSource c;
            if (comics.TryGetValue(id, out c)) { comics.Remove(id); try { c.Dispose(); } catch { } }
            EpubSource e;
            if (epubs.TryGetValue(id, out e)) { epubs.Remove(id); try { e.Dispose(); } catch { } }
        }

        ComicSource GetComic(Book b)
        {
            lock (sessionLock)
            {
                ComicSource c;
                if (comics.TryGetValue(b.Id, out c)) { TouchSession(b.Id); return c; }
                c = ComicSource.Open(b, pageCacheDir);
                comics[b.Id] = c;
                TouchSession(b.Id);
                return c;
            }
        }

        EpubSource GetEpub(Book b)
        {
            lock (sessionLock)
            {
                EpubSource e;
                if (epubs.TryGetValue(b.Id, out e)) { TouchSession(b.Id); return e; }
                e = EpubSource.Open(b.Path);
                epubs[b.Id] = e;
                TouchSession(b.Id);
                return e;
            }
        }

        public void CloseSession(string id)
        {
            if (string.IsNullOrEmpty(id)) return;
            lock (sessionLock) { lru.Remove(id); DisposeSession(id); }
        }

        void CloseAllSessions()
        {
            lock (sessionLock)
            {
                foreach (string id in lru.ToArray()) DisposeSession(id);
                lru.Clear();
                comics.Clear();
                epubs.Clear();
            }
        }

        // ---------------- path allowlist ----------------

        public void AllowFileDir(string path)
        {
            try
            {
                string d = Path.GetDirectoryName(Path.GetFullPath(path));
                if (!string.IsNullOrEmpty(d)) lock (allowLock) extraAllowed.Add(d);
            }
            catch { }
        }

        bool Allowed(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            if (library.IsAllowed(path)) return true;
            lock (allowLock) return extraAllowed.Any(r => Library.IsInside(path, r));
        }

        // ---------------- responses ----------------

        static void WriteAtomic(string path, string text)
        {
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, text, new UTF8Encoding(false));
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }

        void ServeFile(NetworkStream ns, string filePath, string contentType, string cache)
        {
            byte[] data;
            try { data = File.ReadAllBytes(filePath); }
            catch { WriteStatus(ns, 404, "Not found"); return; }
            WriteResponse(ns, 200, "OK", contentType, data, cache);
        }

        // Streams a file honouring a single "bytes=from-to" range, so PDF.js can pull a 100 MB book
        // a chunk at a time instead of buffering all of it before page 1 appears.
        void ServeRanged(NetworkStream ns, string filePath, string contentType, string rangeHeader)
        {
            FileStream fs = null;
            try
            {
                fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 65536);
                long len = fs.Length, start = 0, end = len - 1;
                bool partial = false;

                if (!string.IsNullOrEmpty(rangeHeader) && rangeHeader.StartsWith("bytes=", StringComparison.OrdinalIgnoreCase))
                {
                    string spec = rangeHeader.Substring(6).Split(',')[0].Trim();
                    int dash = spec.IndexOf('-');
                    if (dash >= 0)
                    {
                        string a = spec.Substring(0, dash).Trim(), b = spec.Substring(dash + 1).Trim();
                        if (a.Length == 0)
                        {
                            long tail;
                            if (long.TryParse(b, out tail) && tail > 0) { start = Math.Max(0, len - tail); partial = true; }
                        }
                        else
                        {
                            long s;
                            if (long.TryParse(a, out s)) { start = s; partial = true; }
                            long e2;
                            if (b.Length > 0 && long.TryParse(b, out e2)) end = Math.Min(e2, len - 1);
                        }
                    }
                    if (partial && (start < 0 || start >= len || end < start))
                    {
                        byte[] bb = Encoding.ASCII.GetBytes("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + len + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        ns.Write(bb, 0, bb.Length); ns.Flush(); return;
                    }
                }

                long count = end - start + 1;
                StringBuilder h = new StringBuilder();
                h.Append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
                h.Append("Content-Type: ").Append(contentType).Append("\r\n");
                h.Append("Accept-Ranges: bytes\r\n");
                if (partial) h.Append("Content-Range: bytes ").Append(start).Append('-').Append(end).Append('/').Append(len).Append("\r\n");
                h.Append("Content-Length: ").Append(count).Append("\r\n");
                h.Append(Walls()).Append("Cache-Control: no-cache\r\nConnection: close\r\n\r\n");
                byte[] head = Encoding.ASCII.GetBytes(h.ToString());
                ns.Write(head, 0, head.Length);

                fs.Seek(start, SeekOrigin.Begin);
                byte[] buf = new byte[131072];
                long left = count;
                while (left > 0)
                {
                    int want = (int)Math.Min(buf.Length, left);
                    int got = fs.Read(buf, 0, want);
                    if (got <= 0) break;
                    ns.Write(buf, 0, got);
                    left -= got;
                }
                ns.Flush();
            }
            catch { try { WriteStatus(ns, 404, "Not found"); } catch { } }
            finally { if (fs != null) fs.Dispose(); }
        }

        void WriteJson(NetworkStream ns, string json) { WriteResponse(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json), "no-cache"); }
        void WriteStatus(NetworkStream ns, int code, string text) { WriteResponse(ns, code, text, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(text), "no-cache"); }

        // What a page or a file from here may do in the browser, said with every answer. The page runs the app's own files and no
        // script that is written into it, so what a document carries stays words and pictures. A file a document names (/api/raw, or a file inside a book)
        // is not the app: opened by its address, it runs nothing and has nothing of the app's.
        const string PagePolicy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
            + "connect-src 'self' data: blob:; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        const string FilePolicy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'";
        [ThreadStatic] static bool aFile;   // this connection asks for something under /api/, which is never a page of the app
        static string Walls() { return "X-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: " + (aFile ? FilePolicy : PagePolicy) + "\r\n"; }

        void WriteResponse(NetworkStream ns, int code, string reason, string contentType, byte[] body, string cache)
        {
            try
            {
                StringBuilder h = new StringBuilder();
                h.Append("HTTP/1.1 ").Append(code).Append(' ').Append(reason).Append("\r\n");
                h.Append("Content-Type: ").Append(contentType).Append("\r\n");
                h.Append("Content-Length: ").Append(body.Length).Append("\r\n");
                h.Append("Cache-Control: ").Append(cache ?? "no-cache").Append("\r\n");
                h.Append("Accept-Ranges: none\r\n");
                h.Append(Walls());   // nobody puts the app's page inside their own, and what is in it runs nothing
                h.Append("Connection: close\r\n\r\n");
                byte[] head = Encoding.ASCII.GetBytes(h.ToString());
                ns.Write(head, 0, head.Length);
                if (body.Length > 0) ns.Write(body, 0, body.Length);
                ns.Flush();
            }
            catch { }
        }

        static string GetQuery(string query, string key)
        {
            if (string.IsNullOrEmpty(query)) return null;
            foreach (string pair in query.Split('&'))
            {
                int eq = pair.IndexOf('=');
                string k = eq >= 0 ? pair.Substring(0, eq) : pair;
                if (k == key)
                {
                    string v = eq >= 0 ? pair.Substring(eq + 1) : "";
                    try { return Uri.UnescapeDataString(v.Replace('+', ' ')); } catch { return v; }
                }
            }
            return null;
        }
    }
}
