import { CodeContextEvent, LocalRunCodeContext, TaskLocalEnv } from "partic2/CodeRunner/CodeContext";
import { GenerateRandomString, requirejs, WaitUntil } from "partic2/jsutils1/base";
import { getTypescriptModuleTjs } from "partic2/packageManager/nodecompat";
import { defaultTypescriptLanguageServiec } from "./serverSide";


let __name__=requirejs.getLocalRequireModule(require);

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