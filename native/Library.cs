using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;

namespace ShepherdReader
{
    enum BookType { Unknown = 0, Pdf = 1, Epub = 2, Cbz = 3, Cbr = 4, Cb7 = 5, Image = 6 }

    // 0 = unread, 1 = in progress, 2 = read. Matches Comics++'s UNREAD/IN_PROGRESS/READ and
    // Cover's Status column so either app's data maps straight in.
    static class ReadStatus { public const int Unread = 0, InProgress = 1, Read = 2; }

    class Book
    {
        public string Id;
        public string Path;
        public string Name;          // file name on disk
        public string Title;         // display title, user-editable
        public string Author = "";
        public string Series;
        public int SeriesIndex = -1;
        public BookType Type;

        public int Pages = -1;       // -1 = not counted yet (counting is lazy, never blocks a scan)
        public int CurrentPage;
        // Per-book scroll offset within the page. Cover persists these and it is the difference
        // between "reopens on page 12" and "reopens exactly where you were".
        public double ScrollX, ScrollY;
        public double Zoom;          // 0 = inherit global

        public int Status = ReadStatus.Unread;
        public bool Favorite, Hidden;

        // IsMangaSet distinguishes "user chose this" from "took the global default", so changing
        // the global default never silently flips books the user set by hand. Cover's pattern.
        public bool IsManga, IsMangaSet;

        public string Color;         // dominant cover colour, "#rrggbb"
        public long Added, LastRead;
        public long Size, MTime;
        public bool HasCover;
        public bool Missing;         // path no longer resolves; kept so progress survives a moved drive

        // Per-book setting overrides layered over the globals (Comics++'s two-tier model).
        public Dictionary<string, object> Settings;

        // Set by the reader from the actual scroll position. In a continuous strip several pages
        // share the viewport, so a page index alone can never reach 100% - the reader's own
        // measurement is the accurate one. -1 means "not reported, fall back to the page index".
        public double ReportedProgress = -1;

        public double Progress
        {
            get
            {
                if (ReportedProgress >= 0) return Math.Min(1, ReportedProgress);
                if (Pages <= 1) return CurrentPage > 0 ? 1 : 0;
                double p = (double)CurrentPage / (Pages - 1);
                return p < 0 ? 0 : (p > 1 ? 1 : p);
            }
        }

        public Dictionary<string, object> ToJson()
        {
            Dictionary<string, object> d = new Dictionary<string, object>(StringComparer.Ordinal);
            d["id"] = Id;
            d["path"] = Path;
            d["name"] = Name;
            d["title"] = Title;
            d["author"] = Author ?? "";
            if (Series != null) d["series"] = Series;
            if (SeriesIndex >= 0) d["seriesIndex"] = SeriesIndex;
            d["type"] = TypeName(Type);
            d["pages"] = Pages;
            d["currentPage"] = CurrentPage;
            d["scrollX"] = ScrollX;
            d["scrollY"] = ScrollY;
            if (Zoom > 0) d["zoom"] = Zoom;
            d["status"] = Status;
            d["favorite"] = Favorite;
            d["hidden"] = Hidden;
            d["isManga"] = IsManga;
            d["isMangaSet"] = IsMangaSet;
            if (Color != null) d["color"] = Color;
            d["added"] = Added;
            d["lastRead"] = LastRead;
            d["size"] = Size;
            d["mtime"] = MTime;
            d["hasCover"] = HasCover;
            if (Missing) d["missing"] = true;
            d["progress"] = Progress;
            if (ReportedProgress >= 0) d["reportedProgress"] = ReportedProgress;
            if (Settings != null && Settings.Count > 0) d["settings"] = Settings;
            return d;
        }

        public static Book FromJson(object o)
        {
            string path = Json.GetStr(o, "path", null);
            if (string.IsNullOrEmpty(path)) return null;
            Book b = new Book();
            b.Id = Json.GetStr(o, "id", Guid.NewGuid().ToString("D"));
            b.Path = path;
            b.Name = Json.GetStr(o, "name", System.IO.Path.GetFileName(path));
            b.Title = Json.GetStr(o, "title", System.IO.Path.GetFileNameWithoutExtension(path));
            b.Author = Json.GetStr(o, "author", "");
            b.Series = Json.GetStr(o, "series", null);
            b.SeriesIndex = Json.GetInt(o, "seriesIndex", -1);
            b.Type = ParseType(Json.GetStr(o, "type", null), path);
            b.Pages = Json.GetInt(o, "pages", -1);
            b.CurrentPage = Json.GetInt(o, "currentPage", 0);
            b.ScrollX = Json.GetNum(o, "scrollX", 0);
            b.ScrollY = Json.GetNum(o, "scrollY", 0);
            b.Zoom = Json.GetNum(o, "zoom", 0);
            b.Status = Json.GetInt(o, "status", ReadStatus.Unread);
            b.Favorite = Json.GetBool(o, "favorite", false);
            b.Hidden = Json.GetBool(o, "hidden", false);
            b.IsManga = Json.GetBool(o, "isManga", false);
            b.IsMangaSet = Json.GetBool(o, "isMangaSet", false);
            b.Color = Json.GetStr(o, "color", null);
            b.Added = Json.GetLong(o, "added", 0);
            b.LastRead = Json.GetLong(o, "lastRead", 0);
            b.Size = Json.GetLong(o, "size", 0);
            b.MTime = Json.GetLong(o, "mtime", 0);
            b.HasCover = Json.GetBool(o, "hasCover", false);
            b.ReportedProgress = Json.GetNum(o, "reportedProgress", -1);
            b.Missing = Json.GetBool(o, "missing", false);
            b.Settings = Json.Obj(Json.Get(o, "settings"));
            return b;
        }

        public static string TypeName(BookType t)
        {
            switch (t)
            {
                case BookType.Pdf: return "pdf";
                case BookType.Epub: return "epub";
                case BookType.Cbz: return "cbz";
                case BookType.Cbr: return "cbr";
                case BookType.Cb7: return "cb7";
                case BookType.Image: return "image";
            }
            return "unknown";
        }

        public static BookType ParseType(string name, string fallbackPath)
        {
            if (!string.IsNullOrEmpty(name))
            {
                switch (name)
                {
                    case "pdf": return BookType.Pdf;
                    case "epub": return BookType.Epub;
                    case "cbz": return BookType.Cbz;
                    case "cbr": return BookType.Cbr;
                    case "cb7": return BookType.Cb7;
                    case "image": return BookType.Image;
                }
            }
            return TypeFromPath(fallbackPath);
        }

        public static BookType TypeFromPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return BookType.Unknown;
            switch (System.IO.Path.GetExtension(path).ToLowerInvariant())
            {
                case ".pdf": return BookType.Pdf;
                case ".epub": return BookType.Epub;
                case ".cbz": return BookType.Cbz;
                case ".cbr": return BookType.Cbr;
                case ".cb7": return BookType.Cb7;
            }
            return BookType.Unknown;
        }
    }

    class Shelf
    {
        public string Id;
        public string Name = "";
        public string Color;
        public string ParentId;                       // null = top level; shelves nest (Cover)
        public List<string> BookIds = new List<string>();

        public Dictionary<string, object> ToJson()
        {
            Dictionary<string, object> d = new Dictionary<string, object>(StringComparer.Ordinal);
            d["id"] = Id; d["name"] = Name;
            if (Color != null) d["color"] = Color;
            if (ParentId != null) d["parentId"] = ParentId;
            d["bookIds"] = BookIds.Cast<object>().ToList();
            return d;
        }

        public static Shelf FromJson(object o)
        {
            string id = Json.GetStr(o, "id", null);
            if (string.IsNullOrEmpty(id)) return null;
            Shelf s = new Shelf();
            s.Id = id;
            s.Name = Json.GetStr(o, "name", "");
            s.Color = Json.GetStr(o, "color", null);
            s.ParentId = Json.GetStr(o, "parentId", null);
            List<object> ids = Json.Arr(Json.Get(o, "bookIds"));
            if (ids != null) foreach (object v in ids) { string sv = v as string; if (sv != null) s.BookIds.Add(sv); }
            return s;
        }
    }

    class LibraryRoot
    {
        public string Path;
        public bool Recursive = true;

        public Dictionary<string, object> ToJson()
        {
            Dictionary<string, object> d = new Dictionary<string, object>(StringComparer.Ordinal);
            d["path"] = Path; d["recursive"] = Recursive;
            return d;
        }
    }

    class ScanResult
    {
        public int Added, Existing, Missing, Restored;
        public Dictionary<string, object> ToJson()
        {
            Dictionary<string, object> d = new Dictionary<string, object>(StringComparer.Ordinal);
            d["added"] = Added; d["existing"] = Existing; d["missing"] = Missing; d["restored"] = Restored;
            return d;
        }
    }

    // The library index. One JSON file, loaded once, held in memory, saved atomically.
    //
    // Aquile stored 1,799 separate JSON files (one directory + one file per book) and capped the
    // library at a free-tier limit. This is a single index with no cap. Page counts and covers are
    // deliberately NOT resolved during a scan - opening 1,900 PDFs to count pages is what makes a
    // scan feel like it hangs. They are filled in lazily and cached.
    class Library
    {
        readonly string indexPath;
        readonly object gate = new object();

        readonly List<LibraryRoot> roots = new List<LibraryRoot>();
        readonly List<Shelf> shelves = new List<Shelf>();
        readonly Dictionary<string, Book> byId = new Dictionary<string, Book>(StringComparer.Ordinal);
        readonly Dictionary<string, Book> byPath = new Dictionary<string, Book>(StringComparer.OrdinalIgnoreCase);

        bool dirty;

        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        internal static long NowMs() { return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds; }

        static readonly HashSet<string> BookExt = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { ".pdf", ".epub", ".cbz", ".cbr", ".cb7" };

        static readonly HashSet<string> SkipDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv", ".cache", ".idea", ".vs", "$RECYCLE.BIN", "System Volume Information" };

        public Library(string dataDir)
        {
            indexPath = Path.Combine(dataDir, "library.json");
            Load();
        }

        public bool Dirty { get { lock (gate) return dirty; } }

        // ---------- persistence ----------

        void Load()
        {
            string raw = null;
            try { if (File.Exists(indexPath)) raw = File.ReadAllText(indexPath, Encoding.UTF8); } catch { }
            if (raw == null) return;
            object root = Json.TryParse(raw);
            if (root == null) return;

            List<object> rs = Json.Arr(Json.Get(root, "roots"));
            if (rs != null)
                foreach (object o in rs)
                {
                    string p = Json.GetStr(o, "path", null);
                    if (string.IsNullOrEmpty(p)) continue;
                    roots.Add(new LibraryRoot { Path = p, Recursive = Json.GetBool(o, "recursive", true) });
                }

            List<object> bs = Json.Arr(Json.Get(root, "books"));
            if (bs != null)
                foreach (object o in bs)
                {
                    Book b = Book.FromJson(o);
                    if (b == null) continue;
                    if (byId.ContainsKey(b.Id)) b.Id = Guid.NewGuid().ToString("D");
                    byId[b.Id] = b;
                    byPath[b.Path] = b;
                }

            List<object> sh = Json.Arr(Json.Get(root, "shelves"));
            if (sh != null)
                foreach (object o in sh) { Shelf s = Shelf.FromJson(o); if (s != null) shelves.Add(s); }
        }

        /* Reading a book patches the index roughly every 700ms, and Save() rewrites the WHOLE
         * file — about 933KB for 1,957 books. That is a megabyte of disk churn per second for
         * what is usually a single changed integer. Coalesce: mark dirty, flush at most every
         * few seconds, and always flush on shutdown so nothing is lost.
         */
        const int SaveDebounceMs = 4000;
        System.Threading.Timer saveTimer;
        readonly object saveGate = new object();

        public void SaveSoon()
        {
            lock (saveGate)
            {
                if (saveTimer == null)
                    saveTimer = new System.Threading.Timer(delegate { Save(); }, null, SaveDebounceMs, System.Threading.Timeout.Infinite);
                else
                    saveTimer.Change(SaveDebounceMs, System.Threading.Timeout.Infinite);
            }
        }

        public void Flush() { Save(); }

        public void Save()
        {
            string text;
            lock (gate)
            {
                if (!dirty) return;
                StringBuilder sb = new StringBuilder(1 << 18);
                sb.Append("{\"version\":1,\"roots\":[");
                for (int i = 0; i < roots.Count; i++) { if (i > 0) sb.Append(','); Json.WriteTo(sb, roots[i].ToJson()); }
                sb.Append("],\"shelves\":[");
                for (int i = 0; i < shelves.Count; i++) { if (i > 0) sb.Append(','); Json.WriteTo(sb, shelves[i].ToJson()); }
                sb.Append("],\"books\":[");
                bool first = true;
                foreach (Book b in byId.Values)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Json.WriteTo(sb, b.ToJson());
                }
                sb.Append("]}");
                text = sb.ToString();
                dirty = false;
            }
            // temp + replace: a crash mid-write must never leave a truncated index
            try
            {
                string tmp = indexPath + ".tmp";
                File.WriteAllText(tmp, text, new UTF8Encoding(false));
                if (File.Exists(indexPath)) File.Delete(indexPath);
                File.Move(tmp, indexPath);
            }
            catch { lock (gate) dirty = true; }
        }

        void Touch() { dirty = true; }

        // ---------- roots ----------

        public string[] RootPaths { get { lock (gate) return roots.Select(r => r.Path).ToArray(); } }

        public bool AddRoot(string path, bool recursive)
        {
            string full;
            try { full = Path.GetFullPath(path); } catch { return false; }
            if (!Directory.Exists(full)) return false;
            lock (gate)
            {
                LibraryRoot existing = roots.FirstOrDefault(r => string.Equals(r.Path, full, StringComparison.OrdinalIgnoreCase));
                if (existing != null) { existing.Recursive = recursive; Touch(); return true; }
                roots.Add(new LibraryRoot { Path = full, Recursive = recursive });
                Touch();
            }
            return true;
        }

        // Removing a root drops its books from the index but leaves the files alone.
        public void RemoveRoot(string path)
        {
            string full;
            try { full = Path.GetFullPath(path); } catch { return; }
            lock (gate)
            {
                roots.RemoveAll(r => string.Equals(r.Path, full, StringComparison.OrdinalIgnoreCase));
                List<Book> drop = byId.Values.Where(b => IsInside(b.Path, full)).ToList();
                foreach (Book b in drop) { byId.Remove(b.Id); byPath.Remove(b.Path); }
                foreach (Shelf s in shelves) s.BookIds.RemoveAll(id => !byId.ContainsKey(id));
                Touch();
            }
        }

        public bool IsAllowed(string path)
        {
            lock (gate)
            {
                if (byPath.ContainsKey(path)) return true;
                return roots.Any(r => IsInside(path, r.Path));
            }
        }

        internal static bool IsInside(string child, string parent)
        {
            try
            {
                string c = Path.GetFullPath(child).TrimEnd('\\');
                string p = Path.GetFullPath(parent).TrimEnd('\\');
                if (string.Equals(c, p, StringComparison.OrdinalIgnoreCase)) return true;
                return c.StartsWith(p + "\\", StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        // ---------- scan ----------

        // Enumerates every root and reconciles against the index. Metadata only (size/mtime):
        // no archive is opened, no PDF is parsed, nothing is capped.
        public ScanResult Scan()
        {
            ScanResult res = new ScanResult();
            LibraryRoot[] snapshot;
            lock (gate) snapshot = roots.ToArray();

            List<string> found = new List<string>();
            foreach (LibraryRoot r in snapshot) Collect(r.Path, r.Recursive, 0, found);

            HashSet<string> foundSet = new HashSet<string>(found, StringComparer.OrdinalIgnoreCase);
            long now = NowMs();

            lock (gate)
            {
                foreach (string p in found)
                {
                    Book b;
                    if (byPath.TryGetValue(p, out b))
                    {
                        res.Existing++;
                        if (b.Missing) { b.Missing = false; res.Restored++; Touch(); }
                        try
                        {
                            FileInfo fi = new FileInfo(p);
                            long mt = (long)(fi.LastWriteTimeUtc - Epoch).TotalMilliseconds;
                            if (fi.Length != b.Size || mt != b.MTime)
                            {
                                b.Size = fi.Length; b.MTime = mt;
                                b.Pages = -1;           // file changed: recount lazily
                                Touch();
                            }
                        }
                        catch { }
                        continue;
                    }

                    Book nb = new Book();
                    nb.Id = Guid.NewGuid().ToString("D");
                    nb.Path = p;
                    nb.Name = Path.GetFileName(p);
                    nb.Title = CleanTitle(Path.GetFileNameWithoutExtension(p));
                    nb.Type = Book.TypeFromPath(p);
                    nb.Added = now;
                    try { FileInfo fi = new FileInfo(p); nb.Size = fi.Length; nb.MTime = (long)(fi.LastWriteTimeUtc - Epoch).TotalMilliseconds; }
                    catch { }
                    GuessSeries(nb);
                    byId[nb.Id] = nb;
                    byPath[nb.Path] = nb;
                    res.Added++;
                    Touch();
                }

                foreach (Book b in byId.Values)
                {
                    bool underRoot = snapshot.Any(r => IsInside(b.Path, r.Path));
                    if (!underRoot) continue;
                    bool gone = !foundSet.Contains(b.Path);
                    if (gone != b.Missing) { b.Missing = gone; Touch(); }
                    if (gone) res.Missing++;
                }
            }

            Save();
            return res;
        }

        void Collect(string dir, bool recursive, int depth, List<string> outp)
        {
            if (depth > 24) return;
            IEnumerable<string> entries;
            try { entries = Directory.EnumerateFileSystemEntries(dir); } catch { return; }
            foreach (string e in entries)
            {
                string name = Path.GetFileName(e);
                if (name.Length == 0 || name[0] == '.') continue;
                FileAttributes attr;
                try { attr = File.GetAttributes(e); } catch { continue; }
                if ((attr & FileAttributes.ReparsePoint) != 0) continue;   // don't loop through junctions
                if ((attr & FileAttributes.Directory) != 0)
                {
                    if (!recursive || SkipDirs.Contains(name)) continue;
                    Collect(e, true, depth + 1, outp);
                }
                else if (BookExt.Contains(Path.GetExtension(name)))
                {
                    outp.Add(e);
                }
            }
        }

        // Turn "Al-Sira_al-Nabawiyya-Vol.2__PDF-Room" into something readable. Cover calls this
        // "smart rename"; it only ever affects the display title, never the file.
        internal static string CleanTitle(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return raw;
            string s = raw.Replace('_', ' ').Replace('+', ' ');
            // collapse a trailing source/scanner tag people leave on downloads
            s = System.Text.RegularExpressions.Regex.Replace(s, @"\s*[-|]\s*(PDF\s*Room|PDFRoom|Kalamullah(\.Com)?|Z-?Library|LibGen|annas?-?archive)\s*$", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            s = System.Text.RegularExpressions.Regex.Replace(s, @"\s{2,}", " ");
            s = s.Trim(' ', '-', '.', '_');
            return s.Length == 0 ? raw : s;
        }

        // "VinlandSaga_v13" / "Berserk Volume 14" / "Vol 3" -> series name + index, so volumes of the
        // same work group and next/prev-book ordering is correct.
        internal static void GuessSeries(Book b)
        {
            string t = b.Title ?? "";
            System.Text.RegularExpressions.Match m = System.Text.RegularExpressions.Regex.Match(
                t, @"^(?<name>.*?)[\s_\-]*(?:v|vol|volume|part|book|ch|chapter)[\s_\-\.]*(?<num>\d{1,4})\s*$",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            if (!m.Success) return;
            string name = m.Groups["name"].Value.Trim(' ', '-', '_', '.', ':');
            int num;
            if (name.Length == 0) return;
            if (!int.TryParse(m.Groups["num"].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out num)) return;
            b.Series = name;
            b.SeriesIndex = num;
        }

        // ---------- books ----------

        public Book ById(string id)
        {
            lock (gate) { Book b; return byId.TryGetValue(id ?? "", out b) ? b : null; }
        }

        public Book ByPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            string full; try { full = Path.GetFullPath(path); } catch { return null; }
            lock (gate) { Book b; return byPath.TryGetValue(full, out b) ? b : null; }
        }

        public int Count { get { lock (gate) return byId.Count; } }

        // Registers a file that isn't under any root (an "Open with..." launch). Cover keeps these
        // in a separate StandaloneBook table; one index with a flag is simpler and behaves the same.
        public Book AddStandalone(string path)
        {
            string full;
            try { full = Path.GetFullPath(path); } catch { return null; }
            if (!File.Exists(full)) return null;
            Book existing = ByPath(full);
            if (existing != null) return existing;
            Book b = new Book();
            b.Id = Guid.NewGuid().ToString("D");
            b.Path = full;
            b.Name = Path.GetFileName(full);
            b.Title = CleanTitle(Path.GetFileNameWithoutExtension(full));
            b.Type = Book.TypeFromPath(full);
            b.Added = NowMs();
            try { FileInfo fi = new FileInfo(full); b.Size = fi.Length; b.MTime = (long)(fi.LastWriteTimeUtc - Epoch).TotalMilliseconds; }
            catch { }
            GuessSeries(b);
            lock (gate) { byId[b.Id] = b; byPath[b.Path] = b; Touch(); }
            return b;
        }

        /// <summary>Apply a patch of client-supplied fields to one book. Returns false if unknown.</summary>
        public bool UpdateBook(string id, object patch)
        {
            lock (gate)
            {
                Book b;
                if (!byId.TryGetValue(id ?? "", out b)) return false;
                Dictionary<string, object> p = Json.Obj(patch);
                if (p == null) return false;

                if (p.ContainsKey("currentPage")) b.CurrentPage = Math.Max(0, Json.GetInt(patch, "currentPage", b.CurrentPage));
                if (p.ContainsKey("scrollX")) b.ScrollX = Json.GetNum(patch, "scrollX", b.ScrollX);
                if (p.ContainsKey("scrollY")) b.ScrollY = Json.GetNum(patch, "scrollY", b.ScrollY);
                if (p.ContainsKey("zoom")) b.Zoom = Json.GetNum(patch, "zoom", b.Zoom);
                if (p.ContainsKey("pages")) b.Pages = Json.GetInt(patch, "pages", b.Pages);
                if (p.ContainsKey("progress")) b.ReportedProgress = Math.Max(-1, Math.Min(1, Json.GetNum(patch, "progress", b.ReportedProgress)));
                if (p.ContainsKey("status")) b.Status = Math.Max(0, Math.Min(2, Json.GetInt(patch, "status", b.Status)));
                if (p.ContainsKey("favorite")) b.Favorite = Json.GetBool(patch, "favorite", b.Favorite);
                if (p.ContainsKey("hidden")) b.Hidden = Json.GetBool(patch, "hidden", b.Hidden);
                if (p.ContainsKey("title")) b.Title = Json.GetStr(patch, "title", b.Title);
                if (p.ContainsKey("author")) b.Author = Json.GetStr(patch, "author", b.Author);
                if (p.ContainsKey("series")) b.Series = Json.GetStr(patch, "series", b.Series);
                if (p.ContainsKey("seriesIndex")) b.SeriesIndex = Json.GetInt(patch, "seriesIndex", b.SeriesIndex);
                if (p.ContainsKey("color")) b.Color = Json.GetStr(patch, "color", b.Color);
                if (p.ContainsKey("hasCover")) b.HasCover = Json.GetBool(patch, "hasCover", b.HasCover);
                // setting isManga explicitly is what latches IsMangaSet
                if (p.ContainsKey("isManga")) { b.IsManga = Json.GetBool(patch, "isManga", b.IsManga); b.IsMangaSet = true; }
                if (p.ContainsKey("isMangaSet")) b.IsMangaSet = Json.GetBool(patch, "isMangaSet", b.IsMangaSet);
                if (p.ContainsKey("lastRead")) b.LastRead = Json.GetLong(patch, "lastRead", b.LastRead);
                if (p.ContainsKey("settings"))
                {
                    Dictionary<string, object> s = Json.Obj(Json.Get(patch, "settings"));
                    if (s == null || s.Count == 0) b.Settings = null;
                    else
                    {
                        if (b.Settings == null) b.Settings = new Dictionary<string, object>(StringComparer.Ordinal);
                        foreach (KeyValuePair<string, object> kv in s)
                        {
                            if (kv.Value == null) b.Settings.Remove(kv.Key);
                            else b.Settings[kv.Key] = kv.Value;
                        }
                    }
                }
                Touch();
                return true;
            }
        }

        /// <summary>Record that reading happened: stamps lastRead and promotes Unread -> InProgress.</summary>
        public void MarkOpened(string id)
        {
            lock (gate)
            {
                Book b;
                if (!byId.TryGetValue(id ?? "", out b)) return;
                b.LastRead = NowMs();
                if (b.Status == ReadStatus.Unread) b.Status = ReadStatus.InProgress;
                Touch();
            }
        }

        public void Forget(string id)
        {
            lock (gate)
            {
                Book b;
                if (!byId.TryGetValue(id ?? "", out b)) return;
                byId.Remove(id); byPath.Remove(b.Path);
                foreach (Shelf s in shelves) s.BookIds.Remove(id);
                Touch();
            }
        }

        // Volumes of one series, in order. Backs "read to the end of vol.1, roll into vol.2"
        // (Comics++'s NextPrevBookManager) without returning to the library.
        public Book[] SeriesSiblings(Book b)
        {
            if (b == null) return new Book[0];
            lock (gate)
            {
                IEnumerable<Book> pool;
                if (!string.IsNullOrEmpty(b.Series))
                    pool = byId.Values.Where(x => string.Equals(x.Series, b.Series, StringComparison.OrdinalIgnoreCase));
                else
                {
                    string dir = "";
                    try { dir = Path.GetDirectoryName(b.Path) ?? ""; } catch { }
                    pool = byId.Values.Where(x => { try { return string.Equals(Path.GetDirectoryName(x.Path), dir, StringComparison.OrdinalIgnoreCase); } catch { return false; } });
                }
                return pool.Where(x => !x.Missing)
                           .OrderBy(x => x.SeriesIndex < 0 ? int.MaxValue : x.SeriesIndex)
                           .ThenBy(x => x.Name, StringComparer.OrdinalIgnoreCase)
                           .ToArray();
            }
        }

        // ---------- shelves ----------

        public Shelf CreateShelf(string name, string parentId, string color)
        {
            Shelf s = new Shelf { Id = Guid.NewGuid().ToString("D"), Name = name ?? "", Color = color, ParentId = parentId };
            lock (gate) { shelves.Add(s); Touch(); }
            return s;
        }

        public bool UpdateShelf(string id, object patch)
        {
            lock (gate)
            {
                Shelf s = shelves.FirstOrDefault(x => x.Id == id);
                if (s == null) return false;
                Dictionary<string, object> p = Json.Obj(patch);
                if (p == null) return false;
                if (p.ContainsKey("name")) s.Name = Json.GetStr(patch, "name", s.Name);
                if (p.ContainsKey("color")) s.Color = Json.GetStr(patch, "color", s.Color);
                if (p.ContainsKey("parentId"))
                {
                    string np = Json.GetStr(patch, "parentId", null);
                    if (!WouldCycle(id, np)) s.ParentId = np;
                }
                if (p.ContainsKey("bookIds"))
                {
                    List<object> ids = Json.Arr(Json.Get(patch, "bookIds"));
                    s.BookIds.Clear();
                    if (ids != null)
                        foreach (object v in ids) { string sv = v as string; if (sv != null && byId.ContainsKey(sv)) s.BookIds.Add(sv); }
                }
                Touch();
                return true;
            }
        }

        bool WouldCycle(string shelfId, string newParentId)
        {
            if (string.IsNullOrEmpty(newParentId)) return false;
            if (newParentId == shelfId) return true;
            string cur = newParentId;
            for (int guard = 0; guard < 256 && cur != null; guard++)
            {
                if (cur == shelfId) return true;
                Shelf p = shelves.FirstOrDefault(x => x.Id == cur);
                cur = p == null ? null : p.ParentId;
            }
            return false;
        }

        public void DeleteShelf(string id)
        {
            lock (gate)
            {
                shelves.RemoveAll(x => x.Id == id);
                foreach (Shelf s in shelves) if (s.ParentId == id) s.ParentId = null;
                Touch();
            }
        }

        // ---------- serialization for the client ----------

        public string BooksJson()
        {
            lock (gate)
            {
                StringBuilder sb = new StringBuilder(1 << 18);
                sb.Append('[');
                bool first = true;
                foreach (Book b in byId.Values)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Json.WriteTo(sb, b.ToJson());
                }
                sb.Append(']');
                return sb.ToString();
            }
        }

        public string LibraryJson()
        {
            lock (gate)
            {
                StringBuilder sb = new StringBuilder(1 << 18);
                sb.Append("{\"roots\":[");
                for (int i = 0; i < roots.Count; i++) { if (i > 0) sb.Append(','); Json.WriteTo(sb, roots[i].ToJson()); }
                sb.Append("],\"shelves\":[");
                for (int i = 0; i < shelves.Count; i++) { if (i > 0) sb.Append(','); Json.WriteTo(sb, shelves[i].ToJson()); }
                sb.Append("],\"books\":");
                sb.Append(BooksJsonUnlocked());
                sb.Append(",\"count\":").Append(byId.Count);
                sb.Append('}');
                return sb.ToString();
            }
        }

        string BooksJsonUnlocked()
        {
            StringBuilder sb = new StringBuilder(1 << 18);
            sb.Append('[');
            bool first = true;
            foreach (Book b in byId.Values)
            {
                if (!first) sb.Append(',');
                first = false;
                Json.WriteTo(sb, b.ToJson());
            }
            sb.Append(']');
            return sb.ToString();
        }
    }
}
