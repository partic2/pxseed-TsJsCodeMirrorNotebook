import { CodeContextEvent, LocalRunCodeContext, TaskLocalEnv } from "partic2/CodeRunner/CodeContext";
import { GenerateRandomString, requirejs, WaitUntil } from "partic2/jsutils1/base";
import { getTypescriptModuleTjs } from "partic2/packageManager/nodecompat";
import { path } from "partic2/jsutils1/webutils";
import { RpcSerializeMagicMark } from "partic2/pxprpcClient/registry";
import { defaultTypescriptLanguageServiec } from "./serverSide";


let __name__=requirejs.getLocalRequireModule(require);

/** 目录级启动文件名: 位于notebook所在目录, 由initNotebookCodeEnv引入 */
export const DirectoryStartupFileName='__nbstartup__.ijsnb';
/** startupScript中TS notebook环境初始化代码的起止标识, 便于后续删改和检测是否已存在 */
export const NotebookInitStartupMarkerStart='// ----partic2/TsJsCodeMirrorNotebook START----';
export const NotebookInitStartupMarkerEnd='// ----partic2/TsJsCodeMirrorNotebook END ----';
/** 新建notebook默认写入的startupScript: 初始化TS notebook环境(内部会执行目录级启动脚本) */
export const NotebookInitStartupScript=`${NotebookInitStartupMarkerStart}
await (await import('${__name__}')).initNotebookCodeEnv(_ENV)
${NotebookInitStartupMarkerEnd}`;

/** 为 _ENV.fs 增加在 web 侧打开 FileExplorer 的能力 */
function installFsOpenFileExplorerWebui(_ENV:any){
    let fs=_ENV?.fs;
    if(fs==undefined || typeof fs.openFileExplorerWebui==='function')return;
    fs.openFileExplorerWebui=async function(initPath?:string){  
        let simple=this.simple;
        if(simple==undefined){
            throw new Error('No SimpleFileSystem available.');
        }
        if((simple as any)[RpcSerializeMagicMark]==undefined){
            (simple as any)[RpcSerializeMagicMark]={};
        }
        let targetPath=initPath;
        if(targetPath==undefined){
            let codePath=this.codePath as string|undefined;
            if(codePath!=undefined && codePath.length>0){
                let normalized=codePath.replace(/\\/g,'/');
                let lastSep=normalized.lastIndexOf('/');
                targetPath=lastSep>0?normalized.substring(0,lastSep):(lastSep===0?'/':'');
            }
        }
        //packageManager2 FileExplorer以空字符串表示根目录
        if(targetPath==='/')targetPath='';
        await _ENV.jsnotebook?.callFunctionInNotebookWebui('partic2/packageManager2/viewers/fileviewer','openFileExplorerWindow',
            [{fs:simple,title:'File Explorer',initPath:targetPath}]);
    };
}

/** 已覆盖 import2env 的函数，避免重复覆盖 */
let import2envOverridden=new WeakSet<Function>();

/** 从已有声明片段中收集已被占用的顶层名字，避免 import2env 生成重复声明 */
function collectDeclaredNames(decls:Array<{uid:string,decl:string}>):Set<string>{
    let names=new Set<string>();
    for(let {decl} of decls){
        let found:RegExpExecArray|null;
        let keywordPattern=/(?:declare\s+(?:let|var|const|function|class|enum)|interface|type|class|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
        while((found=keywordPattern.exec(decl))!=null){
            names.add(found[1]);
        }
        let importPattern=/import\s+(?:type\s+)?(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*,?\s*)?(?:\{([^}]*)\}|\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*from/g;
        while((found=importPattern.exec(decl))!=null){
            if(found[1]!=undefined)names.add(found[1]);
            if(found[3]!=undefined)names.add(found[3]);
            for(let part of (found[2]??'').split(',')){
                let local=part.trim().split(/\s+as\s+/).at(-1)?.trim();
                if(local!=null && local.length>0)names.add(local);
            }
        }
    }
    return names;
}

/** 为 import2env 引入的模块写入类型声明(与已有声明重名的导出会跳过) */
function addImport2envTypeDecl(nbexp:any,moduleName:string,exportNames:string[]){
    if(exportNames.length==0)return;
    let uid=__name__+'.import2env.'+moduleName;
    let declared=collectDeclaredNames(
        (nbexp.typeDecl.getAll() as Array<{uid:string,decl:string}>).filter(t1=>t1.uid!==uid)
    );
    let importNames=exportNames.filter(t1=>!declared.has(t1));
    if(importNames.length==0)return;
    nbexp.typeDecl.add({
        uid,
        decl:`// import2env: ${moduleName}\nimport { ${importNames.join(', ')} } from ${JSON.stringify(moduleName)};`
    });
}

/**
 * 覆盖 import2env：除了把模块导出复制进 _ENV，还向 typeDecl 补一条类型声明。
 * 模块导出字段由运行时 import 返回值的键枚举得到，值的类型则由语言服务按模块源码解析。
 */
function installImport2envOverride(_ENV:any){
    let nbexp=_ENV?.jsnotebook?.[__name__];
    if(nbexp==undefined)return;
    let previous=_ENV.import2env;
    if(typeof previous!=='function' || import2envOverridden.has(previous))return;
    let overridden=async function(moduleName:string){
        let mod=await import(moduleName);
        let exportNames=new Array<string>();
        for(let [k1,v1] of Object.entries(mod)){
            _ENV[k1]=v1;
            //'default' 无法按名字 import；非标识符(如 'export=')也无法声明
            if(k1!=='default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k1))exportNames.push(k1);
        }
        try{
            addImport2envTypeDecl(nbexp,moduleName,exportNames);
        }catch(err){}
    };
    //保留挂在原函数上的其他能力(如 import2env 的参数补全)
    for(let k1 of Reflect.ownKeys(previous)){
        if(k1==='length'||k1==='name'||k1==='prototype')continue;
        try{Object.defineProperty(overridden,k1,Object.getOwnPropertyDescriptor(previous,k1)!)}catch(err){}
    }
    import2envOverridden.add(overridden);
    _ENV.import2env=overridden;
}

export async function initNotebookCodeEnv(_ENV?:any){
    if(_ENV==undefined){
        _ENV=TaskLocalEnv.get();
    }
    let ts=await getTypescriptModuleTjs();
    await WaitUntil(()=>_ENV.jsnotebook!=undefined,100,1000);
    let codeContext=_ENV.__codeContext as LocalRunCodeContext;
    if(!codeContext.sourceProcessors.some((t1:any)=>t1.name==__name__)){
        codeContext.sourceProcessors.unshift({
            name:__name__,
            process:async (processContext:{source:string,_ENV:any,declVars:string[]})=>{
                let compiledCode=ts.transpile(
                    processContext.source,
                    {target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022,esModuleInterop:false,verbatimModuleSyntax:true},
                    '__anonymous__.ts',
                    [],
                    '__anonymous__'
                );
                processContext.source=compiledCode;
            }
        })
    }
    if(_ENV.jsnotebook[__name__]==undefined){
        let nbexp={
            typeDecl:{
                __decl:new Map<string,{uid:string,decl:string}>(),
                add(a:{uid?:string,decl:string}){
                    let b={uid:a.uid??GenerateRandomString(),decl:a.decl}
                    let prev=this.__decl.get(b.uid);
                    this.__decl.set(b.uid,b);
                    if(prev==null || prev.decl!==b.decl){
                        _ENV.event.dispatchEvent(new CodeContextEvent(__name__+'.declChange'));
                    }
                    return b.uid;
                },
                del(uid:string){
                    this.__decl.delete(uid);
                    _ENV.event.dispatchEvent(new CodeContextEvent(__name__+'.declChange'));
                },
                getAll(){
                    return Array.from(this.__decl.values())
                }
            },
            async getTypescriptServiceScriptText(uri?:string){
                return (await defaultTypescriptLanguageServiec.get()).getScriptSnapshotText({uri:uri??'file://'+_ENV.fs.codePath});
            }
        }
        _ENV.jsnotebook[__name__]=nbexp;
        _ENV.jsnotebook.notebookViewer.openNotebookFileInWebui=(path:string)=>_ENV.jsnotebook.callMethodAttachedOnNotebookViewer('openNotebookFileInWebui',[path])
        _ENV.jsnotebook.notebookViewer.openNotebookFileInWebuiRepl=(path:string)=>_ENV.jsnotebook.callMethodAttachedOnNotebookViewer('openNotebookFileInWebuiRepl',[path])
        nbexp.typeDecl.add({uid:__name__+'.ENV',decl:`
declare let _ENV:any
declare function deleteVariables(name: string[]): void;
import { Task,logger } from 'partic2/jsutils1/base';
declare let tasks: Record<string, Task>;

type __tsnb_DefaultSimpleFileSystemPath = '@@ExternalLiteralMagicMark@@DefaultSimpleFileSystemPath' | (string & {});
// pxseed 模块 ID（如 partic2/jsutils1/base），补全时按 source 目录列举模块
type __tsnb_PxseedModuleName = '@@ExternalLiteralMagicMark@@PxseedModuleName' | (string & {});
// import2env: 将模块的所有导出引入 _ENV(值在运行时复制，类型由语言服务补全)
declare function import2env(moduleName: __tsnb_PxseedModuleName): Promise<void>;

// 仿照 SimpleFileSystem 接口，但 path 参数用魔术字面量标注
interface __type__SimpleFileSystem {
    ensureInited(): Promise<void>;
    writeAll(path: __tsnb_DefaultSimpleFileSystemPath, data: Uint8Array): Promise<void>;
    readAll(path: __tsnb_DefaultSimpleFileSystemPath): Promise<Uint8Array | null>;
    read(path: __tsnb_DefaultSimpleFileSystemPath, offset: number, buf: Uint8Array): Promise<number>;
    write(path: __tsnb_DefaultSimpleFileSystemPath, offset: number, buf: Uint8Array): Promise<number>;
    delete2(path: __tsnb_DefaultSimpleFileSystemPath): Promise<void>;
    listdir(path: __tsnb_DefaultSimpleFileSystemPath): Promise<{ name: string, type: 'dir' | 'file' }[]>;
    filetype(path: __tsnb_DefaultSimpleFileSystemPath): Promise<'dir' | 'file' | 'none'>;
    mkdir(path: __tsnb_DefaultSimpleFileSystemPath): Promise<void>;
    rename(path: __tsnb_DefaultSimpleFileSystemPath, newPath: __tsnb_DefaultSimpleFileSystemPath): Promise<void>;
    stat(path: __tsnb_DefaultSimpleFileSystemPath): Promise<{ atime: Date, mtime: Date, ctime: Date, birthtime: Date, size: number }>;
    truncate(path: __tsnb_DefaultSimpleFileSystemPath, newSize: number): Promise<void>;
}

interface __type__ENV_fs {
    simple: __type__SimpleFileSystem;
    codePath?: string;
    loadScript(path: __tsnb_DefaultSimpleFileSystemPath): Promise<void>;
    loadNotebook(path: __tsnb_DefaultSimpleFileSystemPath): Promise<any>;
    openFileExplorerWebui(initPath?: __tsnb_DefaultSimpleFileSystemPath): Promise<void>;
}

interface __type__ENV_jsnotebook_notebookViewer {
    openRpcChooser(): Promise<void>;
    updateNotebookCodeCellsData(cellsData: string): Promise<void>;
    setCodeCellsDataOnRemoteJsNotebook(): Promise<void>;
    reconnectCodeContextSoon(): Promise<void>;
    hasMethod(name: string): Promise<boolean>;
    switchNotebookViewerImpl(implFactory?: { module: __tsnb_PxseedModuleName, func: string }): Promise<void>;
    openNotebookFileInWebui(path: string): Promise<void>;
    openNotebookFileInWebuiRepl(path: string): Promise<void>;
}
interface __type__ENV_jsnotebook {
    callMethodAttachedOnNotebookViewer(name: string, argv?: any[], waitResult?: boolean): Promise<any>;
    callFunctionInNotebookWebui(module: __tsnb_PxseedModuleName, fnName: string, args: any[]): Promise<void>;
    notebookViewer: __type__ENV_jsnotebook_notebookViewer;
    startupScript: string;
    extra: Record<string, any>;
    ['${__name__}']: {
        typeDecl: {
            add(a: { uid?: string, decl: string }): string;
            del(uid: string): void;
            getAll(): Array<{ uid: string, decl: string }>
        };
        getTypescriptServiceScriptText(uri?: string): Promise<string | undefined>;
    }
}

declare let jsnotebook: __type__ENV_jsnotebook;
declare let fs:__type__ENV_fs;

`})
    }
    installImport2envOverride(_ENV);
    installFsOpenFileExplorerWebui(_ENV);
    //目录级启动文件通过notebook的startupScript调用本函数时一并执行
    await loadNotebookStartup(_ENV,'./'+DirectoryStartupFileName);
}





export async function getNotebookEnvAllTypeDecl(_ENV?:any):Promise<Array<{uid:string,decl:string}>>{
    if(_ENV==undefined){
        _ENV=TaskLocalEnv.get();
    }
    if(_ENV.jsnotebook[__name__]==undefined){
        await initNotebookCodeEnv(_ENV);
    }
    return _ENV.jsnotebook[__name__].typeDecl.getAll()
}

export async function addNotebookEnvTypeDecl(arg:{_ENV?:any,uid?:string,decl:string}){
    let _ENV=arg._ENV??TaskLocalEnv.get();
    if(_ENV.jsnotebook[__name__]==undefined){
        await initNotebookCodeEnv(_ENV);
    }
    _ENV.jsnotebook[__name__].typeDecl.add(arg);
}

/** 统一路径分隔符, 用于路径解析与比较 */
function normalizeNotebookStartupPath(p:string){
    return p.replace(/\\/g,'/');
}

/** 判断是否是绝对路径(/开头、Windows盘符或UNC路径) */
function isAbsoluteNotebookStartupPath(p:string){
    return p.startsWith('/') || /^[A-Za-z]:\//.test(p) || p.startsWith('//');
}

/** 解析启动文件路径: 相对路径按当前notebook所在目录解析, 无法解析时返回null */
function resolveNotebookStartupPath(_ENV:any,startupPath:string):string|null{
    let normalized=normalizeNotebookStartupPath(startupPath);
    if(isAbsoluteNotebookStartupPath(normalized))return normalized;
    let codePath=_ENV?.fs?.codePath as string|undefined;
    if(codePath==null || codePath.length===0)return null;
    let normalizedCodePath=normalizeNotebookStartupPath(codePath);
    let lastSep=normalizedCodePath.lastIndexOf('/');
    let dir=lastSep>=0?normalizedCodePath.substring(0,lastSep):'';
    return dir.length>0?path.join(dir,normalized):path.join('.',normalized);
}

/**
 * 执行目录级启动文件(默认 __nbstartup__.ijsnb)中的所有cell。
 * 由initNotebookCodeEnv(通过notebook的startupScript注入)调用, 路径相对当前notebook所在目录解析。
 * 同一运行环境中同一文件(按路径+mtime)只执行一次; 启动文件不存在时静默跳过。
 */
export async function loadNotebookStartup(_ENV?:any,startupPath?:string):Promise<void>{
    if(_ENV==undefined){
        _ENV=TaskLocalEnv.get();
    }
    if(_ENV.jsnotebook?.[__name__]==undefined){
        await initNotebookCodeEnv(_ENV);
    }
    let targetPath=resolveNotebookStartupPath(_ENV,startupPath??DirectoryStartupFileName);
    if(targetPath==null)return;
    let codePath=_ENV.fs?.codePath as string|undefined;
    if(codePath!=null && normalizeNotebookStartupPath(codePath).toLowerCase()===targetPath.toLowerCase()){
        //当前打开的就是启动文件自身, 避免递归执行
        return;
    }
    let fs=_ENV.fs?.simple;
    if(fs==null)return;
    if(await fs.filetype(targetPath)!=='file')return;
    let mtimeMs=0;
    try{
        let stat=await fs.stat(targetPath);
        mtimeMs=stat.mtime instanceof Date?stat.mtime.getTime():new Date(stat.mtime).getTime();
    }catch(err){}
    let loadedKey=targetPath.toLowerCase();
    let loadedRegistry=_ENV.__loadedNotebookStartup as Record<string,number>|undefined;
    if(loadedRegistry==null){
        loadedRegistry={};
        _ENV.__loadedNotebookStartup=loadedRegistry;
    }
    if(loadedRegistry[loadedKey]===mtimeMs)return;
    let rawData=await fs.readAll(targetPath);
    if(rawData==null)return;
    let cells=new Array<{cellInput?:string}>();
    try{
        let fileData=JSON.parse(new TextDecoder().decode(rawData));
        let cellsData=fileData?.cells;
        if(typeof cellsData==='string'){
            cellsData=cellsData.length>0?JSON.parse(cellsData):null;
        }
        if(cellsData!=null && Array.isArray(cellsData.cellList)){
            cells=cellsData.cellList;
        }
    }catch(err:any){
        throw new Error(`Invalid notebook startup file "${targetPath}": ${err?.message??err}`);
    }
    let codeContext=_ENV.__codeContext as LocalRunCodeContext|undefined;
    if(codeContext==null){
        throw new Error(`No code context available for notebook startup file "${targetPath}"`);
    }
    for(let cellIndex=0;cellIndex<cells.length;cellIndex++){
        let source=cells[cellIndex]?.cellInput;
        if(typeof source!=='string' || source.trim().length===0)continue;
        let {err}=await codeContext.runCode(source,'');
        if(err!=null){
            let message=`Notebook startup file "${targetPath}" cell #${cellIndex} failed: ${err}`;
            try{_ENV.console?.error?.(message)}catch(e){}
            throw new Error(message);
        }
    }
    loadedRegistry[loadedKey]=mtimeMs;
}