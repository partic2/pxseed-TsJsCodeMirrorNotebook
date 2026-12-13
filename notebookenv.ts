import { CodeContextEvent, LocalRunCodeContext, TaskLocalEnv } from "partic2/CodeRunner/CodeContext";
import { GenerateRandomString, requirejs, WaitUntil } from "partic2/jsutils1/base";
import { getTypescriptModuleTjs } from "partic2/packageManager/nodecompat";
import { defaultTypescriptLanguageServiec } from "./serverSide";


let __name__=requirejs.getLocalRequireModule(require);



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
                    this.__decl.set(b.uid,b);
                    _ENV.event.dispatchEvent(new CodeContextEvent(__name__+'.declChange'));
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