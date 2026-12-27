
import * as React from 'preact'
import { JsxClassComponent, ReactRefEx } from 'partic2/pComponentUi/domui';
import { RunCodeContext } from 'partic2/CodeRunner/CodeContext';
import { RemoteRunCodeContext } from 'partic2/CodeRunner/RemoteCodeContext';
import { getPersistentRegistered, ServerHostWorker1RpcName } from 'partic2/pxprpcClient/registry';
import { NotebookFileData } from 'partic2/JsNotebook/workerinit';
import { NewWindowHandle, openNewWindow } from 'partic2/pComponentUi/workspace';
import { alert, prompt } from 'partic2/pComponentUi/window';
import { getSimpleFileSysteNormalizedWWWRoot } from 'partic2/CodeRunner/JsEnviron';
import { logger, requirejs, throwIfAbortError } from 'partic2/jsutils1/base';
import { path } from 'partic2/jsutils1/webutils';
import { CodeMirrorCellList } from './CodeCell';
import { NotebookInitStartupMarkerStart, NotebookInitStartupScript } from './notebookenv';
import { defaultServerFileSystem } from './webuiutils';

let __name__=requirejs.getLocalRequireModule(require);
let log=logger.getLogger(__name__);

/**
 * 简易的TypeScript交互式运行界面(REPL)。
 *
 * 复用 CodeCell.tsx 中的 CodeMirrorCellList，因此具备:
 *  - TypeScript 类型检查、补全、自动import(via ts language service)
 *  - Enter 运行 cell(runCodeKey='Enter')
 *  - 自动import的代码会由 CodeMirrorCodeCell 同步到代码运行环境执行
 *
 * 文件读写使用与 JsNotebook 相同的 .ijsnb 格式(NotebookFileData)，
 * 代码运行环境为服务端 code context。
 */
export class SimpleRepl extends JsxClassComponent<{
    /** 初始化时打开的 .ijsnb 文件路径，为空表示新建空白REPL */
    initialPath?:string
}>{
    rref={
        list:new ReactRefEx<CodeMirrorCellList>()
    }
    /** 当前关联的 .ijsnb 文件路径，未保存过时为空 */
    currentPath?:string;
    codeContext?:RunCodeContext;
    rpcName:string|null=null;
    fileData=new NotebookFileData();
    error?:string;

    protected async _initialize(){
        await super._initialize();
        this.reactComponentLifecycleEvent.componentDidMount.setListener(__name__+'.SimpleRepl',()=>{
            this.doInit();
        });
    }

    protected async doInit(){
        try{
            if(this.props.initialPath!=undefined){
                await this.openFile(this.props.initialPath);
            }else{
                await this.initNewRepl();
            }
        }catch(err:any){
            throwIfAbortError(err);
            this.error=err.message+'\n'+(err.stack??'');
            this.setState({});
        }
    }

    protected defaultNotebookPath(){
        return path.join(getSimpleFileSysteNormalizedWWWRoot(),__name__,'..','data','untitled.ijsnb');
    }

    /** 新建空白REPL: 清空 cells 并使用新的运行环境 */
    protected async initNewRepl(){
        this.currentPath=undefined;
        this.fileData=new NotebookFileData();
        await this.newCodeContext(ServerHostWorker1RpcName,this.fileData);
        let list=await this.rref.list.waitValid();
        await list.resetState();
        await this.focusCell(-1);
    }

    /**
     * 创建并切换到新的服务端运行环境，同时初始化 jsnotebook 环境。
     * .ijsnb 文件里保存的 rpc / extra / startupScript 会在这里恢复。
     */
    protected async newCodeContext(rpcName:string|null,fileData:NotebookFileData){
        let name=rpcName??ServerHostWorker1RpcName;
        let client=await getPersistentRegistered(name);
        if(client==null)throw new Error(`RPC client "${name}" not found`);
        let codeContext=new RemoteRunCodeContext(await client.ensureConnected());
        //通过startupScript注入TS notebook环境初始化, 内部会执行目录级启动文件
        let startupScript=fileData.startupScript??'';
        if(!startupScript.includes(NotebookInitStartupMarkerStart) && !startupScript.includes('initNotebookCodeEnv')){
            startupScript=NotebookInitStartupScript+(startupScript.length>0?'\n'+startupScript:'');
        }
        let initOpt={codePath:this.currentPath,startupScript,extra:fileData.extra};
        let {err}=await codeContext.runCode(
            `await (await import('partic2/JsNotebook/workerinit')).initNotebookCodeEnv(_ENV,${JSON.stringify(initOpt)});`,'');
        if(err!=null)log.warn('init notebook code env failed',err);
        let old=this.codeContext;
        this.codeContext=codeContext;
        this.rpcName=name;
        this.error=undefined;
        this.setState({});
        if(old!=null){
            try{old.close()}catch(e){}
        }
    }

    protected async openFile(filePath:string){
        let fs=await defaultServerFileSystem.get();
        let data:Uint8Array|null=null;
        try{
            data=await fs.readAll(filePath);
        }catch(err){
            throwIfAbortError(err);
        }
        if(data==null){
            await alert('Notebook file not found:\n'+filePath);
            return;
        }
        let fileData=new NotebookFileData();
        if(data.byteLength>0){
            try{
                fileData.load(data);
            }catch(err:any){
                await alert('Invalid .ijsnb file:\n'+err.message);
                return;
            }
        }
        this.currentPath=filePath;
        this.fileData=fileData;
        await this.newCodeContext(fileData.rpc??ServerHostWorker1RpcName,fileData);
        let list=await this.rref.list.waitValid();
        if(fileData.cells!=null){
            await list.loadFrom(fileData.cells);
        }
        this.setState({});
        await this.focusCell(0);
    }

    /** 读取当前运行环境中的 jsnotebook.extra(如折叠状态)，随文件一起保存 */
    protected async getRuntimeExtra(){
        if(this.codeContext==undefined)return {} as Record<string,any>;
        try{
            let {stringResult}=await this.codeContext.runCode(
                `return JSON.stringify((_ENV.jsnotebook&&_ENV.jsnotebook.extra)||{})`,'');
            if(stringResult!=null)return JSON.parse(stringResult) as Record<string,any>;
        }catch(err){
            throwIfAbortError(err);
        }
        return {} as Record<string,any>;
    }

    async doNew(){
        try{
            await this.initNewRepl();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    async doOpen(){
        let p=await this.askPath(this.currentPath??this.defaultNotebookPath());
        if(p==null)return;
        try{
            await this.openFile(p);
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    async doSave(saveAs=false){
        try{
            let list=await this.rref.list.waitValid();
            if(saveAs || this.currentPath==undefined){
                let p=await this.askPath(this.currentPath??this.defaultNotebookPath());
                if(p==null)return;
                if(!/\.ijsnb$/i.test(p))p+='.ijsnb';
                this.currentPath=p;
            }
            let fileData=new NotebookFileData();
            fileData.cells=list.saveTo();
            fileData.rpc=this.rpcName??undefined;
            fileData.startupScript=this.fileData.startupScript;
            fileData.extra=await this.getRuntimeExtra();
            let fs=await defaultServerFileSystem.get();
            await fs.writeAll(this.currentPath!,fileData.dump());
            this.fileData=fileData;
            this.setState({});
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    protected async askPath(initial:string):Promise<string|null>{
        let input=new ReactRefEx<HTMLInputElement>();
        let dlg=await prompt(<div style={{display:'flex',flexDirection:'column'}}>
            <div>Notebook file(.ijsnb):</div>
            <input type="text" style={{minWidth:'420px',fontFamily:'monospace'}} ref={input}/>
        </div>,{title:'Notebook file path'});
        (await input.waitValid()).value=initial;
        if(await dlg.response.get()=='ok'){
            let value=(await input.waitValid()).value.trim();
            dlg.close();
            return value.length>0?value:null;
        }
        dlg.close();
        return null;
    }

    /** 聚焦第 index 个 cell, index 为负数时聚焦最后一个(没有cell则新建一个) */
    protected async focusCell(index:number){
        let list=await this.rref.list.waitValid();
        let cells=list.getCellList();
        if(cells.length==0){
            await list.newCell();
            cells=list.getCellList();
        }
        let target=cells.at(index<0?cells.length-1:index);
        if(target!=undefined){
            let cell=await target.ref.waitValid();
            await cell.setAsEditTarget();
        }
    }

    protected onKeyDown(ev:React.TargetedKeyboardEvent<HTMLDivElement>){
        if(ev.code==='KeyS' && ev.ctrlKey){
            ev.preventDefault();
            this.doSave();
        }else if(ev.code==='KeyO' && ev.ctrlKey){
            ev.preventDefault();
            this.doOpen();
        }else if(ev.code==='KeyN' && ev.ctrlKey){
            ev.preventDefault();
            this.doNew();
        }
    }

    jsx(): React.ComponentChild {
        if(this.codeContext==undefined){
            return <div style={{padding:'8px',whiteSpace:'pre-wrap'}}>{this.error??'Connecting to code context...'}</div>;
        }
        return <div style={{width:'100%',height:'100%',display:'flex',flexDirection:'column'}}
            onKeyDown={(ev)=>this.onKeyDown(ev)}>
            <div style={{flexGrow:0,flexShrink:0,display:'flex',flexDirection:'row',gap:'12px',alignItems:'center',padding:'2px 4px'}}>
                <a href="javascript:;" onClick={()=>this.doNew()} title="New repl(Ctrl+N)">New</a>
                <a href="javascript:;" onClick={()=>this.doOpen()} title="Open .ijsnb(Ctrl+O)">Open</a>
                <a href="javascript:;" onClick={()=>this.doSave()} title="Save(Ctrl+S)">Save</a>
                <a href="javascript:;" onClick={()=>this.doSave(true)} title="Save as">Save As</a>
                <span style={{flexGrow:1}}></span>
                <span style={{color:'grey'}}>{this.currentPath??'<unsaved>'}</span>
            </div>
            {this.error!=undefined?<pre style={{color:'red',whiteSpace:'pre-wrap'}}>{this.error}</pre>:null}
            <div style={{flexGrow:1,flexShrink:1,minHeight:'0px'}}>
                <CodeMirrorCellList codeContext={this.codeContext} ref={this.rref.list}
                    autoRunImport={true}
                    cellProps={{runCodeKey:'Enter'}}/>
            </div>
        </div>;
    }
}

/** 在新窗口中打开一个 TypeScript 交互式运行界面 */
export async function openSimpleRepl(opt?:{notebookPath?:string}):Promise<NewWindowHandle>{
    let notebookPath=opt?.notebookPath;
    let title=notebookPath!=undefined?'TS REPL:'+notebookPath.substring(notebookPath.lastIndexOf('/')+1):'TS REPL';
    return await openNewWindow(<SimpleRepl initialPath={notebookPath}/>,
        {title,layoutHint:__name__+'.SimpleRepl'});
}
