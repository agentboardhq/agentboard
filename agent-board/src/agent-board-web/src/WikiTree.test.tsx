import {cleanup,fireEvent,render,screen} from '@testing-library/react'
import {afterEach,expect,test,vi} from 'vitest'
import {WikiTree} from './WikiTree'
import type {WikiSummary} from './api'
afterEach(cleanup)
const page=(path:string,title:string):WikiSummary=>({path,title,version:1,updatedBy:'test',updatedAt:'2026-10-13',movedTo:null,deletedAt:null,deletedBy:null,action:null})
const pages=[page('projects/demo','Project overview'),page('projects/demo/setup','Setup guide'),page('other/notes','Other notes')]
test('folders start collapsed and pages that also have children remain independently openable',()=>{
 const open=vi.fn();render(<WikiTree pages={pages} disabled={false} onOpen={open}/>)
 expect(screen.queryByText('Setup guide')).toBeNull()
 fireEvent.click(screen.getByLabelText('Expand projects'))
 fireEvent.click(screen.getByText('Project overview'));expect(open).toHaveBeenCalledWith('projects/demo')
 expect(screen.queryByText('Setup guide')).toBeNull()
 fireEvent.click(screen.getByLabelText('Expand projects/demo'))
 fireEvent.click(screen.getByText('Setup guide'));expect(open).toHaveBeenCalledWith('projects/demo/setup')
 console.log('Verified: collapsed path folders distinguish opening a page from expanding its children.')
})
test('selected page reveals only its branch and refreshing preserves deliberate collapse',()=>{
 const props={pages,selected:'projects/demo/setup',disabled:false,onOpen:vi.fn()}
 const view=render(<WikiTree {...props}/>)
 expect(screen.getByText('Setup guide')).toBeTruthy();expect(screen.queryByText('Other notes')).toBeNull()
 fireEvent.click(screen.getByText('Collapse all'))
 view.rerender(<WikiTree {...props} pages={[...pages]}/>);expect(screen.queryByText('Setup guide')).toBeNull()
 fireEvent.click(screen.getByText('Expand all'));expect(screen.getByText('Other notes')).toBeTruthy()
 console.log('Verified: deep links reveal ancestors, refresh respects collapse, and expand all exposes all branches.')
})


test('project scope removes only its own ancestors while preserving canonical links and root pages',()=>{
 const open=vi.fn();const rows=[...pages,page('projects/demo/sub/notes','Nested notes'),page('projects/demo-other/brief','Different project')]
 const view=render(<WikiTree pages={rows} project="demo" disabled={false} onOpen={open}/>)
 expect(screen.getByText('Setup guide')).toBeTruthy()
 expect(screen.getByText('Project overview')).toBeTruthy()
 expect(screen.queryByLabelText('Expand projects/demo')).toBeNull()
 fireEvent.click(screen.getByText('Setup guide'));expect(open).toHaveBeenLastCalledWith('projects/demo/setup')
 fireEvent.click(screen.getByText('Project overview'));expect(open).toHaveBeenLastCalledWith('projects/demo')
 expect(screen.queryByText('Nested notes')).toBeNull()
 fireEvent.click(screen.getByLabelText('Expand projects/demo/sub'));expect(screen.getByText('Nested notes')).toBeTruthy()
 expect(screen.getByText('other')).toBeTruthy()
 expect(screen.queryByText('Different project')).toBeNull()
 view.rerender(<WikiTree pages={rows} disabled={false} onOpen={open}/>)
 expect(screen.queryByText('Setup guide')).toBeNull()
 expect(screen.getByLabelText('Expand projects')).toBeTruthy()
 console.log('Verified: scoped navigation preserves canonical links, root pages, shared paths and All projects hierarchy.')
})


test('each level lists leaf pages before folders alphabetically by visible label including parent pages',()=>{
 const rows=[page('projects/demo/alpha','Zulu page'),page('projects/demo/zulu','Alpha page'),
  page('projects/demo/a-folder/z','Zebra child'),page('projects/demo/a-folder/a','Apple child'),
  page('projects/demo/a-folder/branch/child','Deep child'),page('projects/demo/parent','Beta parent'),
  page('projects/demo/parent/child','Parent child'),page('projects/demo/c-folder/child','Folder child')]
 const view=render(<WikiTree pages={rows} project="demo" disabled={false} onOpen={vi.fn()}/>)
 const labels=(list:Element)=>Array.from(list.children).map(item=>item.querySelector('.page-link,.wiki-folder-label')?.textContent)
 const root=view.container.querySelector('nav > ul')!
 expect(labels(root)).toEqual(['Alpha page','Zulu page','a-folder','Beta parent','c-folder'])
 fireEvent.click(screen.getByLabelText('Expand projects/demo/a-folder'))
 expect(labels(root.children[2].querySelector('ul')!)).toEqual(['Apple child','Zebra child','branch'])
 console.log('Verified: every level groups leaf pages before folders, treats parent pages as folders, and sorts visible labels alphabetically.')
})
