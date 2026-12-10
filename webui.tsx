
import * as React from 'preact'
import { requirejs } from 'partic2/jsutils1/base';
import { GetJsEntry } from 'partic2/jsutils1/webutils';
import { setBaseWindowView } from 'partic2/pComponentUi/workspace';
import { CodeMirrorNotebook } from './CodeCell';
import { NotebookWorkspace, openNotebookWorkspace } from './notebookWorkspace';


const __name__=requirejs.getLocalRequireModule(require);



export async function codeMirrorNotebookFactory(){
    return CodeMirrorNotebook
}

//Open from packageManager.
export async function main(args:string){
    if(args=='webui'){
        await openNotebookWorkspace();
    }
}

//Optinal support when module is open from url directly. like http://xxxx/pxseed/index.html?__jsentry=<moduleName>
(async ()=>{
    if(__name__==GetJsEntry()){
        setBaseWindowView(<NotebookWorkspace/>);
    }
})();
