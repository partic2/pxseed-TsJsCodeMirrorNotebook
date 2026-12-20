import { GenerateRandomString, requirejs } from "partic2/jsutils1/base";
import { path } from "partic2/jsutils1/webutils";
import { defaultFileSystem, ensureDefaultFileSystem, getSimpleFileSysteNormalizedWWWRoot } from "partic2/CodeRunner/JsEnviron";
import { Singleton, utf8conv } from "partic2/CodeRunner/jsutils2";
import { importRemoteModule } from "partic2/pxprpcClient/pxseedremotefuncs";
import { ServerHostWorker2ForComputeRpc } from "partic2/pxprpcClient/registry";
import { runningRunCodeContextForNotebookFile } from "partic2/JsNotebook/workerinit";


export let defaultTypescriptLanguageServiec=new Singleton(async ()=>{
    let t=await importRemoteModule(ServerHostWorker2ForComputeRpc,'partic2/TsJsCodeMirrorNotebook/cmts/worker') as typeof import('partic2/TsJsCodeMirrorNotebook/cmts/worker')
    return await t.createTsServerWorker()
})

let __name__ = requirejs.getLocalRequireModule(require);


export async function preparePxseedNotebookLspEnviron() {
    await ensureDefaultFileSystem();
    let wwwroot = getSimpleFileSysteNormalizedWWWRoot();
    let nblspenvdir = path.join(wwwroot, __name__, '..', 'nblspenv');
    await defaultFileSystem!.mkdir(nblspenvdir);
    await defaultFileSystem!.mkdir(nblspenvdir+'/src');
}

let tempNotebookFile=new Map<string,{id:string,path:string,uri:string}>();

export async function newTempLspNotebookFile(){
    await ensureDefaultFileSystem();
    let wwwroot = getSimpleFileSysteNormalizedWWWRoot();
    let nblspenvdir = path.join(wwwroot, __name__, '..', 'nblspenv');
    if(tempNotebookFile.size==0){
        for(let t1 of await defaultFileSystem!.listdir(`${nblspenvdir}/src`)){
            if(t1.name.startsWith('nb')){
                defaultFileSystem!.delete2(`${nblspenvdir}/src/${t1.name}`)
            }
        }
    }
    let fileId=GenerateRandomString();
    let path1=`${nblspenvdir}/src/nb${fileId}.ts`;
    tempNotebookFile.set(fileId,{id:fileId,path:path1,uri:'file://'+path1});
    await defaultFileSystem!.writeAll(path1,utf8conv(''));
    return tempNotebookFile.get(fileId)!
}

export async function delTempNotebookFileForLsp(file:{id:string}){
    await ensureDefaultFileSystem();
    let wwwroot = getSimpleFileSysteNormalizedWWWRoot();
    let nblspenvdir = path.join(wwwroot, __name__, '..', 'nblspenv');
    let t1=tempNotebookFile.get(file.id);
    if(t1!=undefined){
        defaultFileSystem!.delete2(t1.path);
        tempNotebookFile.delete(file.id);
    }
}

export async function getEntryNotebookFilePath(){
    await ensureDefaultFileSystem();
    let dataDir=path.join(getSimpleFileSysteNormalizedWWWRoot(),__name__,'..','data');
    let notebookFilePath=path.join(dataDir,'__entry.ijsnb');
    if(await defaultFileSystem!.filetype(notebookFilePath)=='none'){
        await defaultFileSystem!.writeAll(notebookFilePath,new Uint8Array(0));
    }
    await defaultFileSystem!.mkdir(dataDir);
    return notebookFilePath;
}

// ---------- 运行中的notebook管理 ----------

export interface RunningNotebookInfo{
    path:string;
    rpc:string|null;
}

/** 列出运行中的notebook(读取workerinit的运行注册表) */
export async function listRunningNotebooks():Promise<RunningNotebookInfo[]>{
    let result=new Array<RunningNotebookInfo>();
    runningRunCodeContextForNotebookFile.forEach((notebookFile,path1)=>{
        result.push({path:path1,rpc:notebookFile.notebookFileData.rpc??null});
    });
    return result;
}

/** 结束notebook的运行环境: 在目标CodeContext里执行_ENV.close()(不关闭窗口) */
export async function closeRunningNotebook(notebookPath:string){
    let notebookFile=runningRunCodeContextForNotebookFile.get(notebookPath);
    if(notebookFile==null)throw new Error('Notebook is not running: '+notebookPath);
    let codeContext=await notebookFile.ensureRunCodeContextConnector();
    //不等待返回: _ENV.close()正在关闭该CodeContext, 当前任务可能无法正常返回结果
    codeContext.runCode('_ENV.close()').catch(()=>{});
}

// ---------- notebook 关键字搜索(在服务端执行, 避免逐个文件走RPC) ----------

export interface SnippetPart{
    text:string;
    matched:boolean;
}

export interface NotebookSearchResult{
    /** 文件名 */
    name:string;
    path:string;
    size:number;
    /** mtime(ms since epoch)，便于通过JSON传输 */
    mtimeMs:number;
    /** 相对于搜索根目录的路径(用'/'分隔) */
    relPath:string;
    nameMatched:boolean;
    snippet:SnippetPart[]|null;
    /** 关键字所在的cell索引(用于打开后定位) */
    cellIndex?:number;
}

interface NotebookSearchContent{
    /** 按cell顺序保存的cell输入 */
    cells:string[];
    /** startupScript等不属于cell的内容 */
    other:string;
}

/** 递归深度上限, 防止异常目录结构导致无限遍历 */
const NotebookSearchMaxDepth=16;

function normalizePathKey(p:string){
    return p.replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase();
}

/** 判断 p 是否位于 root 之内(或等于 root) */
function isPathInsideRoot(root:string,p:string){
    let r=normalizePathKey(root);
    let v=normalizePathKey(p);
    return v===r || v.startsWith(r+'/');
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

/** 文件内容缓存(key 由 mtime+size 组成)，避免每次搜索重复读取未变化的文件 */
let searchContentCache=new Map<string,{key:string,content:NotebookSearchContent}>();

/**
 * 以 rootDir 为根(包含子目录, 不访问根目录以外的文件)搜索 notebook 文件名与内容。
 * options.searchContent=false 时仅匹配文件名，不读取文件内容。
 * 所有文件读取和文本匹配都在服务端完成，只返回匹配结果。
 */
export async function searchNotebooks(rootDir:string,query:string,options?:{searchContent?:boolean}):Promise<NotebookSearchResult[]>{
    await ensureDefaultFileSystem();
    let fs=defaultFileSystem!;
    let searchContent=options?.searchContent??true;
    let terms=query.toLowerCase().split(/\s+/).filter(t1=>t1.length>0);
    let results=new Array<NotebookSearchResult>();
    if(terms.length===0)return results;
    await walk(rootDir,'',0);
    results.sort((a,b)=>Number(b.nameMatched)-Number(a.nameMatched) ||
        b.mtimeMs-a.mtimeMs || a.relPath.localeCompare(b.relPath));
    return results;

    async function walk(dir:string,relDir:string,depth:number){
        if(depth>NotebookSearchMaxDepth)return;
        let children:{name:string,type:'dir'|'file'}[];
        try{
            children=await fs.listdir(dir);
        }catch(err){
            return;
        }
        for(let child of children){
            let childPath=path.join(dir,child.name);
            //不会越出rootDir(例如跳过指向外部的符号链接)
            if(!isPathInsideRoot(rootDir,childPath))continue;
            let relPath=relDir.length>0?relDir+'/'+child.name:child.name;
            if(child.type==='dir'){
                await walk(childPath,relPath,depth+1);
                continue;
            }
            if(!child.name.toLowerCase().endsWith('.ijsnb'))continue;
            let size=0;
            let mtimeMs=0;
            try{
                let stat=await fs.stat(childPath);
                size=stat.size;
                mtimeMs=stat.mtime.getTime();
            }catch(err){
                continue;
            }
            let nameLower=child.name.toLowerCase();
            if(!searchContent){
                //仅按文件名匹配，不读取内容
                if(!terms.every(t1=>nameLower.includes(t1)))continue;
                results.push({
                    name:child.name,path:childPath,size,mtimeMs,relPath,
                    nameMatched:true,snippet:null
                });
                continue;
            }
            let cacheKey=mtimeMs+':'+size;
            let cached=searchContentCache.get(childPath);
            let content:NotebookSearchContent;
            if(cached!=null && cached.key===cacheKey){
                content=cached.content;
            }else{
                let data:Uint8Array|null=null;
                try{
                    data=await fs.readAll(childPath);
                }catch(err){
                    continue;
                }
                if(data==null)continue;
                content=extractNotebookSearchContent(data);
                searchContentCache.set(childPath,{key:cacheKey,content});
            }
            let contentLower=(content.other+'\n'+content.cells.join('\n')).toLowerCase();
            //所有关键字都必须能在"文件名+内容"中出现
            if(!terms.every(t1=>(nameLower+'\n'+contentLower).includes(t1)))continue;
            let cellIndex=findMatchingCellIndex(content.cells,terms);
            let snippetText=cellIndex!=undefined?content.cells[cellIndex]:content.other;
            results.push({
                name:child.name,path:childPath,size,mtimeMs,relPath,
                nameMatched:terms.every(t1=>nameLower.includes(t1)),
                snippet:makeSnippet(snippetText,terms),
                cellIndex
            });
        }
    }
}

