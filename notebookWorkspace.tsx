import * as React from 'preact'
import { logger, requirejs, throwIfAbortError } from 'partic2/jsutils1/base'
import { path } from 'partic2/jsutils1/webutils'
import { utf8conv } from 'partic2/CodeRunner/jsutils2'
import { NewWindowHandle, openNewWindow } from 'partic2/pComponentUi/workspace'
import { ReactRefEx } from 'partic2/pComponentUi/domui'
import { alert, confirm, prompt } from 'partic2/pComponentUi/window'
import { easyCallRemoteJsonFunction, getPersistentRegistered, ServerHostRpcName, ServerHostWorker1RpcName } from 'partic2/pxprpcClient/registry'
import { NotebookFileData } from 'partic2/JsNotebook/workerinit'
import { defaultServerFileSystem } from './webuiutils'
import { CodeMirrorNotebook } from './CodeCell'

let __name__=requirejs.getLocalRequireModule(require);
let log=logger.getLogger(__name__);

/**
 * Notebook workspace: 用一个目录集中存放 .ijsnb 文件，并提供管理界面。
 *
 * 目录为 <wwwroot>/<module>/workspace。wwwroot 从服务端获取(而不是浏览器URL)，
 * 文件读写通过 defaultServerFileSystem(与 SimpleRepl 一致)。
 */
let workspaceDirPromise:Promise<string>|null=null;

export async function getNotebookWorkspaceDir(){
    if(workspaceDirPromise==null){
        workspaceDirPromise=(async ()=>{
            let rpc=await getPersistentRegistered(ServerHostRpcName);
            if(rpc==null){
                throw new Error('RPC client "'+ServerHostRpcName+'" not found');
            }
            let wwwroot=await easyCallRemoteJsonFunction(await rpc.ensureConnected(),'partic2/jsutils1/webutils','getWWWRoot',[]) as string;
            let dir=path.join(wwwroot,__name__,'..','data','workspace');
            let fs=await defaultServerFileSystem.get();
            await fs.mkdir(dir);
            return dir;
        })();
        workspaceDirPromise.catch(()=>{
            workspaceDirPromise=null;
        });
    }
    return await workspaceDirPromise;
}

export interface NotebookEntry{
    name:string;
    path:string;
    size:number;
    mtime:Date;
}

export async function listNotebooks(dir?:string):Promise<NotebookEntry[]>{
    let fs=await defaultServerFileSystem.get();
    dir=dir??await getNotebookWorkspaceDir();
    let children=await fs.listdir(dir);
    let result=new Array<NotebookEntry>();
    for(let child of children){
        if(child.type!=='file' || !child.name.toLowerCase().endsWith('.ijsnb'))continue;
        let filePath=path.join(dir,child.name);
        let size=0;
        let mtime=new Date(0);
        try{
            let stat=await fs.stat(filePath);
            size=stat.size;
            mtime=stat.mtime;
        }catch(err){
            throwIfAbortError(err);
        }
        result.push({name:child.name,path:filePath,size,mtime});
    }
    result.sort((a,b)=>b.mtime.getTime()-a.mtime.getTime() || a.name.localeCompare(b.name));
    return result;
}

/** 从 .ijsnb 文件内容中提取可搜索的文本，保留各个cell的边界以便定位 */
interface NotebookSearchContent{
    /** 按cell顺序保存的cell输入 */
    cells:string[];
    /** startupScript等不属于cell的内容 */
    other:string;
}

function extractNotebookSearchContent(data:Uint8Array):NotebookSearchContent{
    let cells=new Array<string>();
    let otherParts=new Array<string>();
    try{
        let fileData=JSON.parse(utf8conv(data));
        if(typeof fileData.startupScript==='string' && fileData.startupScript.length>0){
            otherParts.push(fileData.startupScript);
        }
        if(typeof fileData.cells==='string'){
            try{
                let cellsData=JSON.parse(fileData.cells);
                for(let cell of (cellsData?.cellList??[])){
                    cells.push(typeof cell?.cellInput==='string'?cell.cellInput:'');
                }
            }catch(err){}
        }
    }catch(err){}
    return {cells,other:otherParts.join('\n')};
}

/** 找出包含关键字的cell: 优先返回包含全部关键字的cell, 否则返回包含任一关键字的第一个cell */
function findMatchingCellIndex(cells:string[],terms:string[]):number|undefined{
    for(let index=0;index<cells.length;index++){
        let lower=cells[index].toLowerCase();
        if(terms.every(t1=>lower.includes(t1)))return index;
    }
    for(let index=0;index<cells.length;index++){
        let lower=cells[index].toLowerCase();
        if(terms.some(t1=>lower.includes(t1)))return index;
    }
    return undefined;
}

function escapeRegExp(text:string){
    return text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
}

export interface SnippetPart{
    text:string;
    matched:boolean;
}

/** 生成包含第一个匹配位置的上下文片段，并标记匹配到的关键字 */
function makeSnippet(text:string,terms:string[],contextLen=40):SnippetPart[]|null{
    let lower=text.toLowerCase();
    let matchStart=-1;
    let matchLength=0;
    for(let term of terms){
        let index=lower.indexOf(term);
        if(index>=0 && (matchStart<0 || index<matchStart)){
            matchStart=index;
            matchLength=term.length;
        }
    }
    if(matchStart<0)return null;
    let start=Math.max(0,matchStart-contextLen);
    let end=Math.min(text.length,matchStart+matchLength+contextLen*2);
    let slice=text.substring(start,end);
    let pattern=new RegExp('('+terms.map(escapeRegExp).join('|')+')','gi');
    let parts=new Array<SnippetPart>();
    let last=0;
    let found:RegExpExecArray|null;
    while((found=pattern.exec(slice))!=null){
        if(found.index>last)parts.push({text:slice.substring(last,found.index),matched:false});
        parts.push({text:found[0],matched:true});
        last=found.index+found[0].length;
        if(found[0].length===0)pattern.lastIndex++;
    }
    if(last<slice.length)parts.push({text:slice.substring(last),matched:false});
    if(start>0)parts.unshift({text:'…',matched:false});
    if(end<text.length)parts.push({text:'…',matched:false});
    return parts;
}

interface DisplayEntry{
    entry:NotebookEntry;
    nameMatched:boolean;
    snippet:SnippetPart[]|null;
    /** 关键字所在的cell索引(用于打开后定位), 文件名命中或仅startupScript命中时为空 */
    cellIndex?:number;
}

export class NotebookWorkspace extends React.Component<{
    /** 指定工作目录，默认使用 getNotebookWorkspaceDir() */
    workspaceDir?:string
},{}>{
    workspaceDir:string='';
    notebooks=new Array<NotebookEntry>();
    loading=true;
    error?:string;
    searchQuery='';
    /** 搜索状态: null 表示未搜索(展示全部notebook) */
    searchResults:DisplayEntry[]|null=null;
    selectedIndex=0;
    searching=false;
    searchInput=React.createRef<HTMLInputElement>();
    /** 搜索内容缓存, key 由 mtime+size 组成 */
    protected contentCache=new Map<string,{key:string,content:NotebookSearchContent}>();
    /** 搜索序号, 用于丢弃过期的异步搜索结果 */
    protected searchSerial=0;
    protected searchTimer:number|null=null;

    constructor(props:any,ctx:any){
        super(props,ctx);
        this.setState({});
    }

    async componentDidMount(){
        await this.refresh();
    }

    componentWillUnmount(){
        this.searchSerial++;
        if(this.searchTimer!=null){
            clearTimeout(this.searchTimer);
            this.searchTimer=null;
        }
    }

    async refresh(){
        this.loading=true;
        this.error=undefined;
        this.setState({});
        try{
            let dir=this.props.workspaceDir??await getNotebookWorkspaceDir();
            this.workspaceDir=dir;
            this.notebooks=await listNotebooks(dir);
            let count=this.displayedEntries().length;
            if(this.selectedIndex>=count)this.selectedIndex=Math.max(0,count-1);
            this.loading=false;
            this.setState({});
            if(this.searchQuery.trim().length>0){
                this.runSearchSoon(0);
            }
        }catch(err:any){
            throwIfAbortError(err);
            this.loading=false;
            this.error=err.message+'\n'+(err.stack??'');
            this.setState({});
        }
    }

    protected displayedEntries():DisplayEntry[]{
        if(this.searchResults!=null)return this.searchResults;
        return this.notebooks.map(t1=>({entry:t1,nameMatched:false,snippet:null}));
    }

    protected async getNotebookSearchContent(entry:NotebookEntry){
        let cacheKey=entry.mtime.getTime()+':'+entry.size;
        let cached=this.contentCache.get(entry.path);
        if(cached!=null && cached.key===cacheKey)return cached.content;
        let fs=await defaultServerFileSystem.get();
        let data:Uint8Array|null=null;
        try{
            data=await fs.readAll(entry.path);
        }catch(err){
            throwIfAbortError(err);
        }
        let content=data==null?{cells:[],other:''}:extractNotebookSearchContent(data);
        this.contentCache.set(entry.path,{key:cacheKey,content});
        return content;
    }

    protected runSearchSoon(delayMs=200){
        if(this.searchTimer!=null)clearTimeout(this.searchTimer);
        this.searchTimer=setTimeout(()=>{
            this.searchTimer=null;
            this.runSearch().catch((err)=>{
                log.warn('search notebook failed',err);
            });
        },delayMs) as any;
    }

    protected async runSearch(){
        let serial=++this.searchSerial;
        let terms=this.searchQuery.toLowerCase().split(/\s+/).filter(t1=>t1.length>0);
        if(terms.length===0){
            this.searchResults=null;
            this.searching=false;
            this.selectedIndex=0;
            this.setState({});
            return;
        }
        this.searching=true;
        this.setState({});
        let results=new Array<DisplayEntry>();
        for(let entry of this.notebooks){
            let content:NotebookSearchContent={cells:[],other:''};
            try{
                content=await this.getNotebookSearchContent(entry);
            }catch(err){
                throwIfAbortError(err);
            }
            if(serial!==this.searchSerial)return;
            let nameLower=entry.name.toLowerCase();
            let contentLower=(content.other+'\n'+content.cells.join('\n')).toLowerCase();
            //所有关键字都必须能在"文件名+内容"中出现
            let combined=nameLower+'\n'+contentLower;
            if(!terms.every(t1=>combined.includes(t1)))continue;
            let cellIndex=findMatchingCellIndex(content.cells,terms);
            let snippetText=cellIndex!=undefined?content.cells[cellIndex]:content.other;
            results.push({
                entry,
                nameMatched:terms.every(t1=>nameLower.includes(t1)),
                snippet:makeSnippet(snippetText,terms),
                cellIndex
            });
        }
        if(serial!==this.searchSerial)return;
        results.sort((a,b)=>Number(b.nameMatched)-Number(a.nameMatched) ||
            b.entry.mtime.getTime()-a.entry.mtime.getTime() ||
            a.entry.name.localeCompare(b.entry.name));
        this.searchResults=results;
        this.selectedIndex=0;
        this.searching=false;
        this.setState({});
    }

    protected onSearchInput(value:string){
        this.searchQuery=value;
        if(value.trim().length===0){
            this.searchSerial++;
            if(this.searchTimer!=null){
                clearTimeout(this.searchTimer);
                this.searchTimer=null;
            }
            this.searchResults=null;
            this.searching=false;
            this.selectedIndex=0;
            this.setState({});
        }else{
            this.setState({});
            this.runSearchSoon();
        }
    }

    protected moveSelection(delta:number){
        let count=this.displayedEntries().length;
        if(count===0)return;
        this.selectedIndex=((this.selectedIndex+delta)%count+count)%count;
        this.setState({});
    }

    protected onSearchKeyDown(ev:React.TargetedKeyboardEvent<HTMLInputElement>){
        if(ev.key==='ArrowDown'){
            ev.preventDefault();
            this.moveSelection(1);
        }else if(ev.key==='ArrowUp'){
            ev.preventDefault();
            this.moveSelection(-1);
        }else if(ev.key==='Enter'){
            ev.preventDefault();
            this.openSelected();
        }else if(ev.key==='Escape'){
            this.onSearchInput('');
        }
    }

    protected onRootKeyDown(ev:React.TargetedKeyboardEvent<HTMLDivElement>){
        if(ev.ctrlKey && ev.code==='KeyN'){
            ev.preventDefault();
            this.doNew();
        }else if(ev.ctrlKey && ev.code==='KeyF'){
            ev.preventDefault();
            this.searchInput.current?.focus();
            this.searchInput.current?.select();
        }
    }

    protected openSelected(){
        let list=this.displayedEntries();
        if(list.length===0)return;
        let index=Math.min(this.selectedIndex,list.length-1);
        this.openNotebook(list[index].entry,list[index].cellIndex);
    }

    protected deleteSelected(){
        let list=this.displayedEntries();
        if(list.length===0)return;
        let index=Math.min(this.selectedIndex,list.length-1);
        this.deleteNotebook(list[index].entry);
    }

    async openNotebook(entry:NotebookEntry,cellIndex?:number){
        try{
            let rpc=await getPersistentRegistered(ServerHostWorker1RpcName);
            if(rpc==null){
                await alert('RPC client "'+ServerHostWorker1RpcName+'" not found.');
                return;
            }
            await openNewWindow(<CodeMirrorNotebook contextRpc={rpc} notebookPath={entry.path} initialCellIndex={cellIndex}/>,
                {title:'Notebook: '+entry.name,layoutHint:__name__+'.openNotebook'});
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    protected suggestNewName(){
        let names=new Set(this.notebooks.map(t1=>t1.name.toLowerCase()));
        let base='untitled';
        let name=base+'.ijsnb';
        let index=1;
        while(names.has(name.toLowerCase())){
            name=base+(index++)+'.ijsnb';
        }
        return name;
    }

    protected async askNewNotebookName(defaultName:string):Promise<string|null>{
        let input=new ReactRefEx<HTMLInputElement>();
        let dlg=await prompt(<div style={{display:'flex',flexDirection:'column'}}>
            <div>Notebook file name(.ijsnb):</div>
            <input type="text" style={{minWidth:'320px',fontFamily:'monospace'}} ref={input}/>
        </div>,{title:'New Notebook'});
        (await input.waitValid()).value=defaultName;
        let response=await dlg.response.get();
        let value=(await input.waitValid()).value;
        dlg.close();
        return response==='ok'?value:null;
    }

    async doNew(){
        try{
            let name=await this.askNewNotebookName(this.suggestNewName());
            if(name==null)return;
            name=name.trim().replace(/[\\/]+/g,'_');
            if(name.length===0)return;
            if(!/\.ijsnb$/i.test(name))name+='.ijsnb';
            let dir=this.workspaceDir.length>0?this.workspaceDir:await getNotebookWorkspaceDir();
            let filePath=path.join(dir,name);
            let fs=await defaultServerFileSystem.get();
            if(await fs.filetype(filePath)!=='none'){
                await alert('Notebook "'+name+'" already exists.');
                return;
            }
            await fs.writeAll(filePath,new NotebookFileData().dump());
            await this.refresh();
            let entry=this.notebooks.find(t1=>t1.path===filePath);
            if(entry!=undefined)await this.openNotebook(entry);
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    async deleteNotebook(entry:NotebookEntry){
        try{
            let ans=await confirm(`Delete notebook "${entry.name}" permanently?`);
            if(ans!=='ok')return;
            let fs=await defaultServerFileSystem.get();
            await fs.delete2(entry.path);
            this.contentCache.delete(entry.path);
            await this.refresh();
        }catch(err:any){
            throwIfAbortError(err);
            await alert([err.message,err.stack].join('\n'),'Error');
        }
    }

    protected formatTime(time:Date){
        try{
            return time.toLocaleString();
        }catch(err){
            return String(time);
        }
    }

    protected formatSize(size:number){
        if(size<1024)return size+' B';
        if(size<1024*1024)return (size/1024).toFixed(1)+' KB';
        return (size/1024/1024).toFixed(1)+' MB';
    }

    protected renderRow(item:DisplayEntry,index:number){
        let selected=index===this.selectedIndex;
        let rowStyle:React.CSSProperties={
            padding:'4px 6px',borderBottom:'solid 1px #ddd',
            backgroundColor:selected?'rgb(150,150,255)':'transparent'
        };
        return <div key={item.entry.path} style={rowStyle}
            onClick={()=>{this.selectedIndex=index;this.setState({});}}
            onDblClick={()=>this.openNotebook(item.entry,item.cellIndex)}>
            <div style={{display:'flex',flexDirection:'row',gap:'10px',alignItems:'baseline'}}>
                <span style={{fontWeight:'bold',wordBreak:'break-all'}}>{item.entry.name}</span>
                {item.nameMatched?<span style={{color:'grey'}}>[name]</span>:null}
                <span style={{color:'grey'}}>{this.formatSize(item.entry.size)}</span>
                <span style={{color:'grey'}}>{this.formatTime(item.entry.mtime)}</span>
                <span style={{flexGrow:1}}></span>
                <a href="javascript:;" onClick={(ev)=>{ev.stopPropagation();this.openNotebook(item.entry,item.cellIndex);}}>Open</a>
                <a href="javascript:;" onClick={(ev)=>{ev.stopPropagation();this.deleteNotebook(item.entry);}}>Delete</a>
            </div>
            {item.snippet!=null?<div style={{whiteSpace:'pre-wrap',color:'#444',fontFamily:'monospace',
                fontSize:'12px',marginTop:'2px',wordBreak:'break-all'}}>
                {item.snippet.map((part,partIndex)=>part.matched?<mark key={partIndex}>{part.text}</mark>:<span key={partIndex}>{part.text}</span>)}
            </div>:null}
        </div>;
    }

    render():React.ComponentChild{
        let list=this.displayedEntries();
        return <div style={{width:'100%',height:'100%',display:'flex',flexDirection:'column',fontSize:'13px'}}
            onKeyDown={(ev)=>this.onRootKeyDown(ev)}>
            <div style={{flexShrink:0,padding:'4px 6px',display:'flex',flexDirection:'column',gap:'4px',
                borderBottom:'solid 1px grey'}}>
                <div style={{display:'flex',flexDirection:'row',gap:'12px',alignItems:'center'}}>
                    <a href="javascript:;" onClick={()=>this.doNew()} title="New notebook(Ctrl+N)">New Notebook</a>
                    <a href="javascript:;" onClick={()=>this.refresh()}>Refresh</a>
                    <a href="javascript:;" onClick={()=>this.openSelected()} title="Open selected">Open</a>
                    <a href="javascript:;" onClick={()=>this.deleteSelected()} title="Delete selected">Delete</a>
                    <span style={{flexGrow:1}}></span>
                    <span style={{color:'grey',wordBreak:'break-all'}}>{this.workspaceDir}</span>
                </div>
                <div style={{display:'flex',flexDirection:'row',gap:'6px',alignItems:'center'}}>
                    <input ref={this.searchInput} type="text" placeholder="Search notebook name and content..."
                        value={this.searchQuery}
                        style={{flexGrow:1,minWidth:'240px',fontFamily:'monospace'}}
                        onInput={(ev)=>this.onSearchInput((ev.target as HTMLInputElement).value)}
                        onKeyDown={(ev)=>this.onSearchKeyDown(ev)}/>
                    <span style={{color:'grey',minWidth:'110px',textAlign:'right'}}>
                        {this.searching?'searching...':(this.searchResults!=null
                            ?`${this.searchResults.length} matched`:`${this.notebooks.length} notebooks`)}
                    </span>
                </div>
                {this.error!=undefined?<pre style={{color:'red',whiteSpace:'pre-wrap',margin:0}}>{this.error}</pre>:null}
            </div>
            <div style={{flexGrow:1,flexShrink:1,minHeight:0,overflow:'auto'}}>
                {this.loading?<div style={{padding:'6px'}}>Loading...</div>:null}
                {!this.loading && list.length===0
                    ?<div style={{padding:'6px',color:'grey'}}>{this.searchResults!=null
                        ?'No notebook matched.':'No notebook yet. Click "New Notebook" to create one.'}</div>
                    :null}
                {list.map((item,index)=>this.renderRow(item,index))}
            </div>
        </div>;
    }
}

let openedWorkspaceWindow:NewWindowHandle|null=null;

export async function openNotebookWorkspace():Promise<NewWindowHandle>{
    if(openedWorkspaceWindow!=null){
        await openedWorkspaceWindow.activate();
        return openedWorkspaceWindow;
    }
    let handle=await openNewWindow(<NotebookWorkspace/>,{title:'Notebook Workspace',layoutHint:__name__+'.workspace'});
    openedWorkspaceWindow=handle;
    handle.waitClose().then(()=>{
        if(openedWorkspaceWindow===handle)openedWorkspaceWindow=null;
    });
    return handle;
}
