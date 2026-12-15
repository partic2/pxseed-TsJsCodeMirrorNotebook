//worker.ts
import { RpcSerializeMagicMark } from "partic2/pxprpcClient/pxseedremotefuncs";
import type * as ts from 'typescript'
import { type Diagnostic, type LintSource } from "partic2/codemirror2026/prebuilt/@codemirror-lint";
import { assert, GetCurrentTime, logger, requirejs } from "partic2/jsutils1/base";
import { getWWWRoot, path } from "partic2/jsutils1/webutils";
import { defaultFileSystem, ensureDefaultFileSystem, getSimpleFileSysteNormalizedWWWRoot } from "partic2/CodeRunner/JsEnviron";
import { buildTjs } from "partic2/tjshelper/tjsbuilder";
import { utf8conv } from "partic2/CodeRunner/jsutils2";
import { AsyncMemorySystem, createAsyncMemorySystem } from "./vfs";

let tsImpl:typeof ts;


let __inited__=(async ()=>{
    tsImpl=await import('partic2/prebuiltTypescript5d8/typescript' as any);
})();

if (typeof (globalThis as any).Intl === 'undefined') {
    (globalThis as any).Intl = {};
}
if (typeof (globalThis as any).Intl.Collator === 'undefined') {
    class SimpleCollator {
        constructor(_locales?: any, _options?: any) {}
        compare(a: string, b: string): number {
            return a < b ? -1 : a > b ? 1 : 0;
        }
        resolvedOptions() {
            return { locale: 'en', usage: 'sort', sensitivity: 'variant' };
        }
        static supportedLocalesOf(locales: string | string[]) {
            return Array.isArray(locales) ? locales : [locales];
        }
    }
    (globalThis as any).Intl.Collator = SimpleCollator;
}


let __name__ = requirejs.getLocalRequireModule(require);
let log = logger.getLogger(__name__);

// ---------- 诊断转换 ----------
function isDiagnosticWithLocation(
    diagnostic: ts.Diagnostic,
): diagnostic is ts.DiagnosticWithLocation {
    return !!(
        diagnostic.file &&
        typeof diagnostic.start === "number" &&
        typeof diagnostic.length === "number"
    );
}

function tsDiagnosticMessage(
    diagnostic: Pick<ts.Diagnostic, "messageText">,
): string {
    if (typeof diagnostic.messageText === "string") {
        return diagnostic.messageText;
    }
    return diagnostic.messageText.messageText;
}

function convertTSDiagnosticToCM(
    d: ts.DiagnosticWithLocation,
): Diagnostic {
    const start = d.start;
    const message = tsDiagnosticMessage(d);

    return {
        from: start,
        to: start + d.length,
        message: message,
        severity: tsCategoryToSeverity(d),
    };
}

function tsCategoryToSeverity(
    diagnostic: Pick<ts.DiagnosticWithLocation, "category" | "code">,
): Diagnostic["severity"] {
    if (diagnostic.code === 7027) {
        return "warning";
    }
    switch (diagnostic.category) {
        case tsImpl.DiagnosticCategory.Error:
            return "error";
        case tsImpl.DiagnosticCategory.Message:
            return "info";
        case tsImpl.DiagnosticCategory.Warning:
            return "warning";
        case tsImpl.DiagnosticCategory.Suggestion:
            return "info";
    }
}

const ExternalLiteralMagicMark = '@@ExternalLiteralMagicMark@@';

type AsyncMethod<F> = F extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : F;

type AsyncProxy<T> = {
    [K in keyof T]: AsyncMethod<T[K]>;
};

type Invoker = (
    originalFn: (...args: any[]) => any,
    thisArg: any,
    args: any[]
) => Promise<any> | any;


export function createAsyncProxy<T extends object>(
    target: T,
    invoker: Invoker
): AsyncProxy<T> {
    return new Proxy(target, {
        get(t, prop, receiver) {
            const value = Reflect.get(t, prop, receiver);
            if (typeof value !== 'function') {
                return value;
            }
            return (...args: any[]) =>
                Promise.resolve(invoker(value as (...args: any[]) => any, t, args));
        },
    }) as AsyncProxy<T>;
}

class NodeLanguageServerEnvironment {
    [RpcSerializeMagicMark] = {}
    lsHost?: ts.LanguageServiceHost
    languageService?: AsyncProxy<ts.LanguageService>
    openedScripts = new Map<string, { version: string, snapshot?: ts.IScriptSnapshot }>();
    compileSetting: ts.CompilerOptions = {
        target: tsImpl.ScriptTarget.ESNext,
        module: tsImpl.ModuleKind.ESNext,
        lib: ["lib.dom.d.ts", "lib.es2021.d.ts"],
        jsx: tsImpl.JsxEmit.React,
        paths: {},
    }
    projectVersion = 0;
    pxseedLibBaseDir = '';
    sys!: ts.System;
    vfs?: AsyncMemorySystem
    /** 置位后TS会重新解析模块(用于VFS异步加载完成后纠正冷启动时的"找不到模块") */
    moduleResolutionInvalidated = false;
    /** VFS在语言服务调用期间加载出新文件/目录的次数，用于判断是否需要重新解析模块 */
    fsChangedSerial = 0;

    /** 强制下一次创建program时重新解析所有模块引用 */
    invalidateModuleResolution() {
        this.moduleResolutionInvalidated = true;
        this.projectVersion++;
    }

    async waitPending(): Promise<{ fileSystemChanged: boolean }> {
        if (this.vfs != undefined) {
            if (this.vfs.pending.length > 0) {
                await this.vfs.waitPending();
                this.projectVersion++;
                this.fsChangedSerial++;
                return { fileSystemChanged: true };
            }
        }
        return { fileSystemChanged: false };
    }

    async initializeVfs() {
        await ensureDefaultFileSystem();
        await defaultFileSystem!.ensureInited();
        this.vfs = await createAsyncMemorySystem({ fs: defaultFileSystem! })
        this.sys = this.vfs.system;
    }

    async initialize() {
        await this.initializeVfs();
        if (this.sys == undefined) {
            this.sys = tsImpl.sys;
        }
        this.pxseedLibBaseDir = path.join(getSimpleFileSysteNormalizedWWWRoot(), '..', 'source');
        //npm 依赖与 @types 位于 npmdeps/node_modules，与源码一起参与模块解析
        let npmdepsDir = path.join(getSimpleFileSysteNormalizedWWWRoot(), '..', 'npmdeps', 'node_modules');
        if (this.compileSetting.paths!['*'] == undefined) {
            this.compileSetting.paths!['*'] = [this.pxseedLibBaseDir + '/*'];
        }
        if (!this.compileSetting.paths!['*'].includes(npmdepsDir + '/*')) {
            this.compileSetting.paths!['*'].push(npmdepsDir + '/*');
        }
        //与 tsconfig.base.json 对齐: node 解析 + npmdeps 下的 @types 全局类型
        if (this.compileSetting.moduleResolution == undefined) {
            this.compileSetting.moduleResolution = tsImpl.ModuleResolutionKind.Node10;
        }
        if (this.compileSetting.typeRoots == undefined) {
            this.compileSetting.typeRoots = [path.join(npmdepsDir, '@types')];
        }
        if (this.compileSetting.skipLibCheck == undefined) {
            this.compileSetting.skipLibCheck = true;
        }
        if (this.compileSetting.allowSyntheticDefaultImports == undefined) {
            this.compileSetting.allowSyntheticDefaultImports = true;
        }
        let typesDir=path.join(this.pxseedLibBaseDir,'partic2','prebuiltTypescript5d8','types');
        this.compileSetting.lib=this.compileSetting.lib!.map(t1=>path.join(typesDir,t1));

        this.lsHost = {
            getProjectVersion: () => String(this.projectVersion),
            getScriptFileNames: () => Array.from(this.openedScripts.keys()),
            getScriptVersion: (fileName) => {
                let t1 = this.openedScripts.get(fileName);
                if (t1 == undefined) {
                    return '1';
                } else {
                    return t1.version;
                }
            },
            getScriptSnapshot: (fileName) => {
                let s = this.openedScripts.get(fileName);
                if (s != undefined) {
                    return s.snapshot
                }
                if (!this.sys.fileExists(fileName)) return undefined;
                return tsImpl.ScriptSnapshot.fromString(this.sys.readFile(fileName) ?? '');
            },
            getCurrentDirectory: () => this.vfs?.rootDir ?? '/',
            getCompilationSettings: () => this.compileSetting,
            getDefaultLibFileName: (options) => path.join(typesDir,'lib.d.ts'),
            fileExists: (path) => {
                if (this.openedScripts.has(path)) {
                    return true;
                }
                return this.sys.fileExists(path);
            },
            readFile: this.sys.readFile,
            readDirectory: (...argv: any[]) => {
                return (this.sys.readDirectory as any)(...argv);
            },
            //语言服务据此枚举 typeRoots 下的 @types(首次未加载时返回空, 由重试循环补齐)
            directoryExists: (dirName) => {
                return this.sys.directoryExists?.(dirName) ?? false;
            },
            getDirectories: (dirName) => {
                return this.sys.getDirectories?.(dirName) ?? [];
            }
        };
        //TS内部会调用host.hasInvalidatedResolutions判断能否复用旧的模块解析结果。
        //VFS是异步加载的，冷启动时首次解析可能得到"找不到模块"的负缓存，这里支持主动失效。
        (this.lsHost as any).hasInvalidatedResolutions = () => this.moduleResolutionInvalidated;
        this.languageService = createAsyncProxy(tsImpl.createLanguageService(this.lsHost), async (fn, thisArg, args) => {
            let result = undefined;
            do {
                result = await fn.apply(thisArg, args);
            } while ((await this.waitPending()).fileSystemChanged)
            return result;
        });
        return this;
    }

    async getSignaturesFromSymbol(
        path: string,
        pos: number,
    ): Promise<{ signature: string; documentation: string }[]> {
        const ls = this.languageService;
        const program = await ls?.getProgram();
        if (!ls || !program) return [];

        try {
            const sourceFile = program.getSourceFile(path);
            if (!sourceFile) return [];

            const checker = program.getTypeChecker();
            const node = this.findNodeAtPosition(sourceFile, pos);
            if (!node) return [];

            let target: ts.Node | undefined = node;
            if (tsImpl.isCallExpression(node)) target = node.expression;
            else if (tsImpl.isIdentifier(node)) target = node;
            else if (node.parent && tsImpl.isCallExpression(node.parent))
                target = node.parent.expression;

            if (!target) return [];

            const symbol = checker.getSymbolAtLocation(target);
            if (!symbol) return [];

            const type = checker.getTypeOfSymbolAtLocation(symbol, target);
            const signatures = type.getCallSignatures();
            if (signatures.length === 0) return [];

            return signatures.map((sig) => {
                const sigText = checker.signatureToString(
                    sig,
                    target,
                    tsImpl.TypeFormatFlags.NoTruncation |
                    tsImpl.TypeFormatFlags.WriteArrowStyleSignature,
                );
                const docs = sig.getDocumentationComment(checker);
                const docText = tsImpl.displayPartsToString(docs);
                return { signature: sigText, documentation: docText };
            });
        } catch (e) {
            log.error(e);
            return [];
        }
    }

    findNodeAtPosition(
        sourceFile: ts.SourceFile,
        pos: number,
    ): ts.Node | undefined {
        function find(node: ts.Node): ts.Node | undefined {
            if (pos < node.getFullStart() || pos >= node.getEnd()) return undefined;
            let result: ts.Node | undefined;
            node.forEachChild((child) => {
                const r = find(child);
                if (r) result = r;
            });
            return result ?? node;
        }
        return find(sourceFile);
    }

    async getSourceFile(fileName: string): Promise<ts.SourceFile | undefined> {
        let r = (await this.languageService?.getProgram())?.getSourceFile(fileName)
        return r;
    }

    /** 获取 openedScripts 中某个文件的当前 snapshot 全文 */
    getScriptSnapshotText(fileName: string): string | undefined {
        let f = this.openedScripts.get(fileName);
        if (f == undefined || f.snapshot == undefined) return undefined;
        return f.snapshot.getText(0, f.snapshot.getLength());
    }

    updateFile(fileName: string, content: string, range?: [number, number]) {
        this.projectVersion++;
        let f = this.openedScripts.get(fileName);
        if (f == undefined) {
            let t1 = tsImpl.ScriptSnapshot.fromString(content);
            this.openedScripts.set(fileName, { version: String(GetCurrentTime().getTime()), snapshot: t1 });
        } else if (range == undefined) {
            let t1 = tsImpl.ScriptSnapshot.fromString(content);
            f.snapshot = t1;
            f.version = String(GetCurrentTime().getTime())
        } else {
            let text = f.snapshot!.getText(0, f.snapshot!.getLength());
            text = text.substring(0, range[0]) + content + text.substring(range[1])
            f.snapshot = tsImpl.ScriptSnapshot.fromString(text);
            f.version = String(GetCurrentTime().getTime())
        }
    }

    deleteFile(fileName: string) {
        if (this.openedScripts.has(fileName)) {
            this.openedScripts.delete(fileName);
        }
        this.sys.deleteFile?.(fileName);
    }
}

export interface TsServerNameDefinition {
    uri: string,
    name: string,
    span: [number, number],
    summary: string
}

interface CustomModuleExports {
    mtimeMs: number;
    getCompletions?: () => any[];
    validate?: (value: unknown) => string | null | undefined;
}


// ============================================================
// 外部字面量类型注册表
// 字面量样式：ExternalLiteralMagicMark+key
// 例：@@ExternalLiteralMagicMark@@DefaultSimpleFileSystemPath
// 用于标注类型时: path:'@@ExternalLiteralMagicMark@@DefaultSimpleFileSystemPath'|(string&{})
// ============================================================
export let externalLiteralTypeRegistry = new Map<string, {
    getAutocompletion?:(a0:{
        uri: string,
        pos: number,
        explicit: boolean,
        tsserver: TsServerWorker,
        node: ts.StringLiteral
    }) => Promise<Array<{label: string, kind?: string, details?: string}>>
}>();


/**
 * DefaultSimpleFileSystemPath：通过 defaultFileSystem.listdir 做文件/目录路径补全。
 *
 * 语义（与 cell 里书写路径的习惯一致：相对路径相对 www 根，绝对路径原样）：
 *  - 光标前的路径片段按 `/` 切分为 dirPart + prefix
 *  - dirPart 为空 → 列 www 根
 *  - 绝对路径（`/...` 或 `C:/...`）原样传给 listdir
 *  - `./`、`../` 及普通相对路径 → 拼到 www 根上再 listdir
 *  - 返回 label 是完整路径（因为主流程把替换范围设为字面量内部起点）
 *
 * 注意：不能基于 vfs.rootDir 换算。vfs 的 rootDir 恒为 '/'，
 * 于是 "/data/x" 会被切成 "data/x"（相对路径），listdir 必然失败；
 * 也不能依赖 fs 对相对路径的 cwd 解析，因为不同 worker 的 cwd 不一致。
 */
externalLiteralTypeRegistry.set('DefaultSimpleFileSystemPath', {
    async getAutocompletion({ node, pos }) {
        if (!defaultFileSystem) return [];

        const sourceFile = node.getSourceFile();
        const contentStart = node.getStart() + 1;
        const stringEnd = node.getEnd() - 1;
        // 钳制光标到字面量内部，避免落在引号外
        const cursorPos = Math.max(contentStart, Math.min(pos, stringEnd));
        // 直接从源码截取，避免 node.text 的 escape 解码导致偏移错位
        const partialPath = sourceFile.text
            .slice(contentStart, cursorPos)
            .replace(/\\/g, '/');

        const lastSep = partialPath.lastIndexOf('/');
        const dirPart = lastSep >= 0 ? partialPath.slice(0, lastSep + 1) : '';
        const prefix = partialPath.slice(lastSep + 1);

        const wwwRoot = getSimpleFileSysteNormalizedWWWRoot().replace(/\/+$/, '');
        let dirToList: string;
        if (dirPart === '') {
            dirToList = wwwRoot || '/';
        } else if (/^([/\\]|[A-Za-z]:)/.test(dirPart)) {
            dirToList = dirPart;
        } else {
            dirToList = wwwRoot + '/' + dirPart;
        }
        dirToList = dirToList.replace(/\/+$/, '') || '/';
        if(!dirToList.startsWith('/')){
            dirToList = '/' + dirToList;
        }
        let list: Array<{ name: string; type: 'dir' | 'file' }>;
        try {
            list = await defaultFileSystem.listdir(dirToList);
        } catch (e) {
            log.warn('DefaultSimpleFileSystemPath listdir failed', dirToList, e);
            return [];
        }

        const lowerPrefix = prefix.toLowerCase();
        const entries: Array<{ label: string; kind: string }> = [];

        for (const item of list) {
            if (lowerPrefix && !item.name.toLowerCase().startsWith(lowerPrefix)) continue;
            const isDir = item.type === 'dir';
            entries.push({
                label: dirPart + item.name ,
                kind: isDir ? 'directory' : 'file',
            });
        }

        return entries;
    }
});

const pxseedModuleFileExtensions = ['.ts', '.tsx', '.js', '.jsx'];

/**
 * PxseedModuleName：pxseed 模块 ID 补全（source 下的相对路径去扩展名，
 * 如 `partic2/jsutils1/base`、`demo/webui`）。
 *
 * 与 import 说明符补全的区别：这里要直接补出完整模块 ID，所以目录和源文件都列出。
 *  - 目录补成 `xxx/` 结尾，选中后可继续补全下一级（label 即完整模块 ID 前缀）
 *  - 源文件去掉 .ts/.tsx/.js/.jsx 扩展名后即为模块 ID
 *  - `.d.ts` 跳过（与同名 .ts 的模块 ID 相同）
 *  - 只列举目录，不读取文件内容
 */
externalLiteralTypeRegistry.set('PxseedModuleName', {
    async getAutocompletion({ node, pos, tsserver }) {
        if (!defaultFileSystem) return [];
        const baseDir = tsserver.env?.pxseedLibBaseDir;
        if (!baseDir) return [];

        const sourceFile = node.getSourceFile();
        const contentStart = node.getStart() + 1;
        const stringEnd = node.getEnd() - 1;
        // 钳制光标到字面量内部，避免落在引号外
        const cursorPos = Math.max(contentStart, Math.min(pos, stringEnd));
        const partialPath = sourceFile.text
            .slice(contentStart, cursorPos)
            .replace(/\\/g, '/');

        const lastSep = partialPath.lastIndexOf('/');
        const dirPart = lastSep >= 0 ? partialPath.slice(0, lastSep + 1) : '';
        const prefix = (lastSep >= 0 ? partialPath.slice(lastSep + 1) : partialPath).toLowerCase();

        const dirToList = dirPart === '' ? baseDir : baseDir + '/' + dirPart;
        let list: Array<{ name: string; type: 'dir' | 'file' }>;
        try {
            list = await defaultFileSystem.listdir(dirToList);
        } catch (e) {
            log.warn('PxseedModuleName listdir failed', dirToList, e);
            return [];
        }

        const entries: Array<{ label: string; kind: string }> = [];
        const seen = new Set<string>();
        for (const item of list) {
            const lowerName = item.name.toLowerCase();
            if (prefix && !lowerName.startsWith(prefix)) continue;
            if (item.type === 'dir') {
                const label = dirPart + item.name ;
                if (seen.has(label)) continue;
                seen.add(label);
                entries.push({ label, kind: 'directory' });
            } else {
                const ext = pxseedModuleFileExtensions.find((t1) => lowerName.endsWith(t1));
                if (ext == undefined || lowerName.endsWith('.d.ts')) continue;
                const label = dirPart + item.name.slice(0, -ext.length);
                if (seen.has(label)) continue;
                seen.add(label);
                entries.push({ label, kind: 'module' });
            }
        }
        entries.sort((a, b) =>
            Number(a.kind !== 'directory') - Number(b.kind !== 'directory') ||
            (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
        return entries;
    },
});

// ============================================================
// TsServerWorker
// ============================================================
export class TsServerWorker {
    [RpcSerializeMagicMark] = {};
    initialized = false;
    env?: NodeLanguageServerEnvironment;

    constructor(env: NodeLanguageServerEnvironment) {
        this.env = env;
    }

    async initialize() {
        await this.env!.initialize();
        this.initialized = true;
        return this;
    }

    protected convertUriToPath(uri: string) {
        assert(uri.startsWith('file:///'));
        if (!getWWWRoot().startsWith('/')) {
            //on Windows?
            uri = uri.substring(8);
        } else {
            uri = uri.substring(7);
        }
        return uri;
    }

    protected convertPathBacktoUri(path: string) {
        if (!path.startsWith('/')) {
            path = '/' + path;
            path = path.replace(/\\/g, '/');
        }
        return 'file://' + path;
    }

    // ---------------------------------------------------------------------
    // 上下文分析
    // ---------------------------------------------------------------------

    protected async getImportStringContext(fileName: string, position: number) {
        const env = this.env;
        if (!env) return null;
        const program = await env.languageService?.getProgram();
        if (!program) return null;
        const sourceFile = program.getSourceFile(fileName);
        if (!sourceFile) return null;

        const node = env.findNodeAtPosition(sourceFile, position);
        if (!node || !tsImpl.isStringLiteral(node)) return null;

        const parent = node.parent;
        let isModuleSpecifier = false;
        if (tsImpl.isImportDeclaration(parent) || tsImpl.isExportDeclaration(parent)) {
            if (parent.moduleSpecifier !== node) return null;
            isModuleSpecifier = true;
        } else if (
            tsImpl.isCallExpression(parent) &&
            parent.expression.kind === tsImpl.SyntaxKind.ImportKeyword &&
            parent.arguments.length > 0 &&
            parent.arguments[0] === node
        ) {
            isModuleSpecifier = true;
        }
        if (!isModuleSpecifier) return null;

        const text = node.text;
        const contentStart = node.getStart() + 1;
        const partialPath = text.slice(0, Math.max(0, position - contentStart));
        const lastSlashInContent = partialPath.lastIndexOf('/');
        const segmentStart = contentStart + lastSlashInContent + 1;

        return { nodeStart: node.getStart(), partialPath, segmentStart };
    }

    protected async getImportCompletions(partialPath: string) {
        const baseDir = this.env!.pxseedLibBaseDir;

        const entries: ts.CompletionEntry[] = [];
        const normalized = partialPath.replace(/\\/g, '/');
        const endsWithSlash = normalized.endsWith('/');

        let dirToList: string;
        if (normalized.length === 0) {
            dirToList = baseDir;
        } else {
            const target = path.join(
                baseDir,
                endsWithSlash ? normalized + '_' : normalized
            );
            dirToList = path.dirname(target);
        }
        if (await defaultFileSystem!.filetype(dirToList) !== 'dir') {
            return entries;
        }

        const lastSegment = endsWithSlash ? '' : (normalized.split('/').pop() || '');
        const files = await defaultFileSystem!.listdir(dirToList);
        for (const file of files) {
            if (file.type != 'dir') continue;
            if (lastSegment && !file.name.toLowerCase().startsWith(lastSegment.toLowerCase())) {
                continue;
            }
            entries.push({
                name: file.name,
                kind: tsImpl.ScriptElementKind.moduleElement,
                kindModifiers: '',
                sortText: '0' + file.name,
            });
        }
        return entries;
    }

    // ---------------------------------------------------------------------
    // 对外 RPC
    // ---------------------------------------------------------------------

    async updateFile({ uri, code, range }: { uri: string; code: string, range?: [number, number] }) {
        let path = this.convertUriToPath(uri);
        let env = this.env;
        if (!env) return;
        const existing = await env.getSourceFile(path);
        if (existing) {
            if (code === existing.getFullText()) return false;
            env.updateFile(path, code, range);
            return true;
        }
        env.updateFile(path, code, range);
        await env.getSourceFile(path);
        return true;
    }

    /** 获取 TypeScript 语言服务中某个已打开文件的当前 snapshot 全文 */
    async getScriptSnapshotText({ uri }: { uri: string }): Promise<string | undefined> {
        let path = this.convertUriToPath(uri);
        return this.env?.getScriptSnapshotText(path);
    }

    async getLints({
        uri, range
    }: {
        uri: string; range?: [number, number]
    }) {
        let path = this.convertUriToPath(uri);
        let env = this.env;
        if (!env) return [];
        const exists = await env.getSourceFile(path);
        if (!exists) return [];

        const computeDiagnostics = async () => {
            const syntaticDiagnostics = await env.languageService!.getSyntacticDiagnostics(path);
            const semanticDiagnostics = await env.languageService!.getSemanticDiagnostics(path);
            return [...syntaticDiagnostics, ...semanticDiagnostics].filter(
                (diagnostic): diagnostic is ts.DiagnosticWithLocation =>
                    isDiagnosticWithLocation(diagnostic),
            );
        };

        const fsSerialBefore = env.fsChangedSerial;
        let diagnostics = await computeDiagnostics();
        //两种情况需要重新解析模块后再算一次:
        //1. 出现"找不到模块"(TS2307/2306): 冷启动时VFS还没加载完npm依赖;
        //2. 诊断期间VFS又异步加载了新文件/目录: 传递依赖(例如playwright的
        //   index.d.ts里 `export * from 'playwright-core'`)可能被缓存成解析失败,
        //   受skipLibCheck影响不会报2307, 只表现为模块成员为空、代码补全失效。
        if (diagnostics.some(t1 => t1.code === 2307 || t1.code === 2306) ||
            env.fsChangedSerial !== fsSerialBefore) {
            await env.vfs?.waitPending();
            env.invalidateModuleResolution();
            try {
                diagnostics = await computeDiagnostics();
            } finally {
                env.moduleResolutionInvalidated = false;
            }
        }

        if (range != undefined) {
            diagnostics = diagnostics.filter(t1 => t1.start >= range[0] && t1.start <= range[1]);
        }

        return diagnostics.map(convertTSDiagnosticToCM);
    }

    async getAutocompletion(args: { uri: string; pos: number, explicit: boolean }) {
        const env = this.env;
        if (!env) return null;
        const fsSerialBefore = env.fsChangedSerial;
        let result = await this.computeAutocompletion(args);
        //冷启动时模块可能还没解析出成员(例如playwright经playwright-core间接导出),
        //表现为补全为空。等异步VFS加载完并强制重新解析模块后再请求一次。
        if ((result == null || result.entries.length === 0) &&
            env.fsChangedSerial !== fsSerialBefore) {
            await env.vfs?.waitPending();
            env.invalidateModuleResolution();
            try {
                result = await this.computeAutocompletion(args);
            } finally {
                env.moduleResolutionInvalidated = false;
            }
        }
        return result;
    }

    protected async computeAutocompletion({ uri, pos, explicit }: { uri: string; pos: number, explicit: boolean }) {
        const path = this.convertUriToPath(uri);
        const env = this.env;
        if (!env) return null;

        const program = await env.languageService?.getProgram();
        const sourceFile = program?.getSourceFile(path);
        if (!sourceFile) return null;
        const rawContents = sourceFile.getFullText();
        if (rawContents === undefined) return null;

        // 光标处节点：import 路径补全和外部字面量补全共用
        const node = env.findNodeAtPosition(sourceFile, pos);

        // 封装：把 CompletionEntry 映射成客户端格式（lazy codeActions）
        const mapEntry = (t1: ts.CompletionEntry) => ({
            label: t1.name,
            kind: t1.kind,
            details: (t1 as any).labelDetails?.detail,
            // 用于延迟解析 codeActions（自动 import / hasAction）
            source: (t1 as any).source as string | undefined,
            hasAction: (t1 as any).hasAction as true | undefined,
            data: (t1 as any).data as unknown,
            replacementSpan: t1.replacementSpan,
        });

        // 1. import 模块说明符：目录补全
        const importCtx = await this.getImportStringContext(path, pos);
        if (importCtx) {
            const dirEntries = await this.getImportCompletions(importCtx.partialPath);
            const segmentStart = Math.min(importCtx.segmentStart, pos);

            const baseInfo = await env.languageService!.getCompletionsAtPosition(
                path, pos,
                {
                    includeCompletionsForModuleExports: true,
                    includeCompletionsForImportStatements: true,
                },
                {},
            );
            const baseMapped = (baseInfo?.entries ?? []).map(mapEntry);
            const dirMapped = dirEntries.map(mapEntry);

            const merged = [...dirMapped, ...baseMapped];
            if (merged.length > 0) {
                return { from: segmentStart, entries: merged };
            }
            // 继续走默认逻辑
        }

        // 2. 默认补全 + 外部字面量补全
        const completionInfo = await env.languageService!.getCompletionsAtPosition(
            path, pos,
            {
                includeCompletionsForModuleExports: true,
                includeCompletionsForImportStatements: true,
            },
            {},
        );
        if (!completionInfo) return null;

        type EntryOut = {
            label: string;
            kind: string;
            details?: string;
            source?: string;
            hasAction?: true;
            data?: unknown;
            replacementSpan?: ts.TextSpan;
        };
        const entries: EntryOut[] = [];
        // 若产生外部字面量补全，from 必须锚定到字面量内部起点，
        // 否则 label（完整路径）会被插到光标位置导致路径重复。
        let magicLiteralFrom: number | undefined = undefined;

        for (const t1 of completionInfo.entries) {
            if (
                t1.name.startsWith(ExternalLiteralMagicMark) &&
                node != undefined &&
                tsImpl.isStringLiteral(node)
            ) {
                if (magicLiteralFrom === undefined) {
                    magicLiteralFrom = node.getStart() + 1;
                }
                const literalSourceName = t1.name.substring(ExternalLiteralMagicMark.length);
                const registrySource = externalLiteralTypeRegistry.get(literalSourceName);
                if (registrySource?.getAutocompletion != undefined) {
                    for (const t2 of await registrySource.getAutocompletion({
                        uri, pos, explicit, tsserver: this, node,
                    })) {
                        if (t2.kind == undefined) t2.kind = 'literal';
                        entries.push({
                            label: t2.label,
                            kind: t2.kind,
                            details: t2.details,
                        });
                    }
                }
            } else {
                entries.push(mapEntry(t1));
            }
        }

        const from =
            magicLiteralFrom !== undefined
                ? magicLiteralFrom
                : completionInfo.optionalReplacementSpan?.start ?? pos;

        return { from, entries };
    }

    /** 懒解析单个 completion entry 的 codeActions（自动 import 所需） */
    async resolveCompletionCodeActions({
        uri, pos, entryName, source, data,
    }: {
        uri: string;
        pos: number;
        entryName: string;
        source?: string;
        data?: unknown;
    }): Promise<readonly ts.FileTextChanges[] | undefined> {
        const path = this.convertUriToPath(uri);
        const env = this.env;
        if (!env) return undefined;
        try {
            const details = await env.languageService!.getCompletionEntryDetails(
                path, pos, entryName, {}, source, undefined, data as any,
            );
            return details?.codeActions?.flatMap(a => a.changes);
        } catch (e) {
            log.warn('resolveCompletionCodeActions failed', e);
            return undefined;
        }
    }

    async getHover({ uri, pos }: { uri: string; pos: number }) {
        const path = this.convertUriToPath(uri);
        const env = this.env;
        if (!env) return null;
        const sourcePos = pos;

        try {
            const ls = env.languageService!;

            let quickInfo = await ls.getQuickInfoAtPosition(path, sourcePos);
            if (!quickInfo) {
                return null;
            }

            const start = quickInfo.textSpan.start;

            let typeDef = await ls.getTypeDefinitionAtPosition(path, sourcePos);
            let def = await ls.getDefinitionAtPosition(path, sourcePos);

            const html = this.renderQuickInfoHtml(quickInfo);

            return {
                start,
                end: start + quickInfo.textSpan.length,
                typeDef,
                def,
                quickInfo: html,
            };
        } catch (e) {
            log.error(e);
            return null;
        }
    }

    protected escapeHtml(s: string): string {
        return s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    protected partsToText(parts: ts.SymbolDisplayPart[] | undefined): string {
        if (!parts) return '';
        return parts.map((p) => p.text).join('');
    }

    renderQuickInfoHtml(quickInfo: ts.QuickInfo): string {
        const esc = (s: string) => this.escapeHtml(s);

        const mainSignature = this.partsToText(quickInfo.displayParts);
        const mainDoc = quickInfo.documentation
            ? this.partsToText(quickInfo.documentation)
            : '';

        const codeStyle =
            'font-family: var(--cm-font-monospace, ui-monospace, SFMono-Regular, Menlo, monospace);' +
            'white-space: pre-wrap;' +
            'word-break: break-word;' +
            'margin: 0;';

        const docStyle =
            'font-family: inherit;' +
            'font-size: 0.9em;' +
            'opacity: 0.85;' +
            'margin-top: 4px;' +
            'white-space: pre-wrap;' +
            'word-break: break-word;';

        let html = `<div style="display:block;max-width:560px;">`;
        html += `<div style="display:block;margin:0;"><pre style="${codeStyle}"><code style="${codeStyle}">${esc(
            mainSignature,
        )}</code></pre></div>`;
        if (mainDoc) {
            html += `<div style="${docStyle}">${esc(mainDoc).replace(/\n/g, '<br/>')}</div>`;
        }
        html += `</div>`;
        return html;
    }

    async getDefinition({ uri, pos }: { uri: string, pos: number }): Promise<TsServerNameDefinition[] | null> {
        let path = this.convertUriToPath(uri);
        let env = this.env;
        if (!env) return null;
        let defs = await env.languageService!.getDefinitionAtPosition(path, pos);
        if (defs == undefined) return null;
        let result = new Array<TsServerNameDefinition>();
        let tjs = await buildTjs();
        for (let t1 of defs) {
            let fileContent = utf8conv(await tjs.readFile(t1.fileName));
            let start = fileContent.lastIndexOf('\n', t1.textSpan.start);
            start = start < 0 ? 0 : start;
            let end = fileContent.indexOf('\n', t1.textSpan.start + t1.textSpan.length);
            end = end < 0 ? fileContent.length : end;
            result.push({
                uri: this.convertPathBacktoUri(t1.fileName),
                span: [t1.textSpan.start, t1.textSpan.start + t1.textSpan.length],
                name: t1.name,
                summary: fileContent.substring(start, end).trim()
            })
        }
        return result;
    }

    async getEnv() {
        return this.env;
    }
}

export let lastCreateTsServerWorker: TsServerWorker | null = null;
export async function createTsServerWorker() {
    await __inited__;
    lastCreateTsServerWorker = await new TsServerWorker(new NodeLanguageServerEnvironment()).initialize();
    return lastCreateTsServerWorker;
}