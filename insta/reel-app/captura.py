import asyncio
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(); pg=await b.new_page(viewport={'width':390,'height':844},device_scale_factor=2)
        await pg.goto('http://localhost:8765/app/?demo=1&limpo=1'); await pg.wait_for_timeout(7000)
        await pg.add_style_tag(content='.mascote,#mascote,[class*=mascot],[id*=mascot]{display:none!important}')
        # esconde avatar flutuante: qualquer img redonda fixa no canto
        await pg.evaluate("[...document.querySelectorAll('*')].filter(e=>{const s=getComputedStyle(e);return s.position==='fixed'&&e.getBoundingClientRect().width<90&&e.getBoundingClientRect().width>40&&e.getBoundingClientRect().bottom>600}).forEach(e=>e.style.display='none')")
        await pg.screenshot(path='cap/dash.png')
        await pg.evaluate("state.view='launch';render();window.scrollTo(0,0)"); await pg.wait_for_timeout(400)
        await pg.get_by_text('Texto livre').click(); await pg.wait_for_timeout(300)
        await pg.click('#cmdInput')
        frase='recebi 13º salário 3.200'
        await pg.screenshot(path='cap/t00.png')
        for i,ch in enumerate(frase,1):
            await pg.keyboard.type(ch); await pg.screenshot(path=f'cap/t{i:02d}.png')
        await pg.get_by_text('Lançar →').click(); await pg.wait_for_timeout(1800)
        await pg.screenshot(path='cap/res.png')
        await pg.evaluate("state.view='dashboard';render();window.scrollTo(0,0)"); await pg.wait_for_timeout(900)
        await pg.evaluate("[...document.querySelectorAll('*')].filter(e=>{const s=getComputedStyle(e);return s.position==='fixed'&&e.getBoundingClientRect().width<90&&e.getBoundingClientRect().width>40&&e.getBoundingClientRect().bottom>600}).forEach(e=>e.style.display='none')")
        await pg.screenshot(path='cap/dash2.png')
        for k,y in enumerate([0,150,300,420]):
            await pg.evaluate(f"window.scrollTo(0,{y})"); await pg.wait_for_timeout(150); await pg.screenshot(path=f'cap/d{k}.png')
        await pg.evaluate("state.view='planning';render();window.scrollTo(0,0)"); await pg.wait_for_timeout(900)
        for k,y in enumerate([0,200,400,600,800]):
            await pg.evaluate(f"window.scrollTo(0,{y})"); await pg.wait_for_timeout(150); await pg.screenshot(path=f'cap/p{k}.png')
        await b.close()
asyncio.run(main())
