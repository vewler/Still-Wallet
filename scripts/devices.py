"""
Makes the two 3D devices on the homepage: the MacBook Air and the black iPhone.

    pip install bpy==4.5.18 fonttools brotli pillow        (Python 3.11)
    python scripts/devices.py laptop screen.png
    python scripts/devices.py phone screen.png

screen.png is a flat screenshot of .laptop-screen (1280x832) or .phone-screen. It only lights the body, the page draws the real screen on top.
Q sets the quality for a quick look, e.g. Q=.1. STILL=0 leaves out the picture and only makes the model.

Writes to public/brand:
    <name>.webp          picture at rest, for touch, for browsers without WebGL and until the model is loaded
    <name>-model.gz      the model: every corner as x y z (16 bit) and its spot in the skin (16 bit), then the triangles
    <name>-skin.webp     the light and color of every surface, rendered at rest and wrapped onto the model
    <name>-light.webp    how that light changes when the model is turned right, left, up and down (2x2, gray = no change)
and prints the numbers for src/components/device3d.ts and the CSS matrix of the screen at rest.
"""
import bpy, bmesh, gzip, math, os, struct, sys, tempfile
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree
NAME=sys.argv[1]; SCREEN=os.path.abspath(sys.argv[2]); LAPTOP=NAME=='laptop'
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT=os.environ.get('OUT',ROOT+'/public/brand'); TMP=tempfile.mkdtemp(); Q=float(os.environ.get('Q',1))
YAW,PITCH=(14,8) if LAPTOP else (16.1,9.2)          # how far the light is made for, in degrees each way: `light` in device3d.ts, the page turns up to that far
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene; col=sc.collection

# ---------- materials and shapes ----------
def mat(name,color,metal=0,rough=.5,**k):
    m=bpy.data.materials.new(name); m.use_nodes=True
    b=m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value=(*color,1); b.inputs['Metallic'].default_value=metal; b.inputs['Roughness'].default_value=rough
    for n,v in k.items(): b.inputs[n].default_value=v
    return m
def picture(m,path,socket,x0,y0,w,h,strength=None,mix=None):
    """lay a picture over the model from above, x0 y0 = lower left corner in cm"""
    t=m.node_tree; b=t.nodes['Principled BSDF']; tc=t.nodes.new('ShaderNodeNewGeometry'); at=t.nodes.new('ShaderNodeAttribute'); at.attribute_name='flat'
    im=t.nodes.new('ShaderNodeTexImage'); im.image=bpy.data.images.load(path); im.extension='CLIP'
    mp=t.nodes.new('ShaderNodeMapping'); mp.vector_type='POINT'; mp.inputs['Location'].default_value=(-x0/w,-y0/h,0); mp.inputs['Scale'].default_value=(1/w,1/h,1)
    t.links.new(at.outputs['Vector'],mp.inputs[0]); t.links.new(mp.outputs[0],im.inputs[0])
    if mix:
        a=t.nodes.new('ShaderNodeMix'); a.data_type='RGBA'; a.inputs[6].default_value=b.inputs['Base Color'].default_value; a.inputs[7].default_value=(*mix,1)
        t.links.new(im.outputs[0],a.inputs[0]); t.links.new(a.outputs[2],b.inputs['Base Color'])
    else: t.links.new(im.outputs[0],b.inputs[socket])
    if strength:
        t.links.new(im.outputs[0],b.inputs['Emission Color']); b.inputs['Emission Strength'].default_value=strength
def rr(w,d,r,n=20,rb=None):
    pts=[]; B=r if rb is None else rb
    for sx,sy,q,a0 in ((1,1,r,0),(-1,1,r,90),(-1,-1,B,180),(1,-1,B,270)):
        cx,cy=sx*(w/2-q),sy*(d/2-q)
        for i in range(n+1):
            a=math.radians(a0+90*i/n); pts.append((cx+q*math.cos(a),cy+q*math.sin(a)))
    return pts
def slab(name,w,d,r,z0,z1,m,bt=0,bb=0,seg=6,n=20,rb=None,top=True,bottom=True):
    """rounded box; bt / bb = roundover of the top and bottom edge, built as offset rings"""
    rings=[]
    if bb: rings+=[(bb*(1-math.sin(math.pi/2*i/seg)),z0+bb*(1-math.cos(math.pi/2*i/seg))) for i in range(seg+1)]
    else: rings.append((0,z0))
    if bt: rings+=[(bt*(1-math.cos(math.pi/2*i/seg)),z1-bt*(1-math.sin(math.pi/2*i/seg))) for i in range(seg+1)]
    else: rings.append((0,z1))
    bm=bmesh.new(); vr=[]
    for off,z in rings:
        o=min(off,r*.96); vr.append([bm.verts.new((x,y,z)) for x,y in rr(w-2*off,d-2*off,max(r-o,.004),n,None if rb is None else max(rb-min(off,rb*.96),.004))])
    N=len(vr[0])
    for a,b in zip(vr,vr[1:]):
        for i in range(N): bm.faces.new((a[i],a[(i+1)%N],b[(i+1)%N],b[i]))
    if bottom: bm.faces.new(vr[0][::-1])
    if top: bm.faces.new(vr[-1])
    return mesh(name,bm,m)
def ring(name,outer,inner,z,m):
    """flat frame between two outlines with the same number of points"""
    bm=bmesh.new(); a,b=[[bm.verts.new((x,y,z)) for x,y in l] for l in (outer,inner)]
    for i in range(len(a)): bm.faces.new((a[i],a[(i+1)%len(a)],b[(i+1)%len(a)],b[i]))
    return mesh(name,bm,m)
def mesh(name,bm,m):
    me=bpy.data.meshes.new(name); bm.normal_update(); bm.to_mesh(me); bm.free()
    ob=bpy.data.objects.new(name,me); col.objects.link(ob); me.materials.append(m); smooth(me); return ob
def smooth(me):
    for p in me.polygons: p.use_smooth=True
    me.set_sharp_from_angle(angle=math.radians(35))
def cut(ob,tool):
    mo=ob.modifiers.new('b','BOOLEAN'); mo.operation='DIFFERENCE'; mo.object=tool; mo.solver='EXACT'
    bpy.context.view_layer.update(); bpy.context.view_layer.objects.active=ob
    bpy.ops.object.modifier_apply(modifier='b'); bpy.data.objects.remove(tool); smooth(ob.data)
def screen_mat():
    m=bpy.data.materials.new('screen'); m.use_nodes=True; n=m.node_tree; n.nodes.clear()
    o=n.nodes.new('ShaderNodeOutputMaterial'); em=n.nodes.new('ShaderNodeEmission'); em.inputs['Strength'].default_value=1.2
    im=n.nodes.new('ShaderNodeTexImage'); im.image=bpy.data.images.load(SCREEN); u=n.nodes.new('ShaderNodeUVMap'); u.uv_map='screen'
    n.links.new(u.outputs[0],im.inputs[0]); n.links.new(im.outputs['Color'],em.inputs['Color']); n.links.new(em.outputs[0],o.inputs['Surface']); return m
def display(x0,y0,w,h,z,r=.004,n=1):
    pts=[(x+x0+w/2,y+y0+h/2) for x,y in rr(w,h,r,n)]
    me=bpy.data.meshes.new('disp'); me.from_pydata([(x,y,z) for x,y in pts],[],[range(len(pts))])
    uv=me.uv_layers.new(name='screen')
    for l in me.loops: x,y=pts[l.vertex_index]; uv.data[l.index].uv=((x-x0)/w,(y-y0)/h)
    ob=bpy.data.objects.new('disp',me); col.objects.link(ob); me.materials.append(screen_mat()); return ob

GLASS=mat('glass',(.004,.004,.005),0,.12,**{'Specular IOR Level':.03}); DARK=mat('dark',(.01,.01,.011),0,.6)
HOLE=mat('hole',(.003,.003,.003),0,.8,**{'Specular IOR Level':0})

# ---------- MacBook Air 13.6", silver ----------
def laptop():
    BW,BD,TH=30.41,21.5,.74
    ALU=mat('alu',(.70,.71,.73),1,.36); PAD=mat('pad',(.70,.71,.73),1,.345); KEY=mat('key',(.020,.020,.023),0,.42)
    base=slab('base',BW,BD,1.2,-TH,0,ALU,bt=.04,bb=.30,seg=6,n=20); base.location.y=-BD/2
    # keyboard: a shallow recess in the same metal, every key sits in its own opening
    KW,KD=27.5,11.1; kt=-1.45; ky=kt-KD/2
    t=slab('t',KW,KD,.40,-.055,.2,ALU); t.location=(0,ky,0); cut(base,t)
    PW,PD=12.7,8.0; py=-13.05-PD/2
    t=slab('t',PW+.06,PD+.06,.55,-.06,.2,HOLE,n=10); t.location=(0,py,0); cut(base,t)
    p=slab('pad',PW,PD,.53,-.05,-.010,PAD,bt=.010,seg=2,n=10,bottom=False); p.location=(0,py,0)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=64,ring_count=32,radius=1,location=(0,-BD+.02,.05)); t=bpy.context.object; t.scale=(2.2,.36,.30); t.data.materials.append(ALU); smooth(t.data); cut(base,t)
    # the headphone jack is the only thing on the right side
    bpy.ops.mesh.primitive_cylinder_add(radius=.185,depth=.5,location=(BW/2,-2.6,-.36),rotation=(0,math.pi/2,0),vertices=28); t=bpy.context.object; t.data.materials.append(HOLE); cut(base,t)
    for x in (-12.4,12.4):
        for y in (-2,-19.5): bpy.ops.mesh.primitive_cylinder_add(radius=.6,depth=.12,location=(x,y,-TH-.05)); bpy.context.object.data.materials.append(DARK)
    # legends are drawn flat and laid over the keys
    f=TTFont(ROOT+'/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'); f.flavor=None
    instantiateVariableFont(f,{'wght':470}).save(TMP+'/inter.ttf')
    PX=120; art=Image.new('L',(round(KW*PX),round(KD*PX)),0); pen=ImageDraw.Draw(art)
    def text(s,x,y,size,a='mm'): pen.text(((x+KW/2)*PX,(kt-y)*PX),s,fill=205,font=ImageFont.truetype(TMP+'/inter.ttf',round(size*PX*.96)),anchor=a)
    U=1.885; gap=.27; x0=-14.5*U/2; rh=(KD-.16)/6; y0=kt-.08
    def key(x,w,row,top=0,h=1):
        kw=w*U-gap; full=rh-gap; kd=full if h==1 else (full-.09)/2
        cx=x0+(x+w/2)*U; cy=y0-rh*row-gap/2-(kd/2 if top==0 else full-kd/2); r=.2 if h==1 else .16
        k=slab('k',kw,kd,r,-.054,.004,KEY,bt=.03,seg=2,n=4,bottom=False); k.location=(cx,cy,0)
        o=slab('gap',kw+.07,kd+.07,r+.035,-.056,-.0535,HOLE,n=4,bottom=False); o.location=(cx,cy,0)
        return cx,cy,kw,kd
    def lay(row,items):
        x=0
        for lab,w,kind in items:
            cx,cy,kw,kd=key(x,w,row); x+=w
            if kind=='c': text(lab,cx,cy,.60)
            elif kind=='2': text(lab[0],cx,cy+.30,.44); text(lab[1],cx,cy-.32,.44)
            elif kind=='f': text(lab,cx,cy-.38,.28)
            elif kind=='l': text(lab,cx-kw/2+.18,cy-kd/2+.20,.35,'ls')
            elif kind=='r': text(lab,cx+kw/2-.18,cy-kd/2+.20,.35,'rs')
    lay(0,[('esc',1.5,'l')]+[(f'F{i}',1,'f') for i in range(1,13)]+[('',1,'')])
    lay(1,[(s,1,'2') for s in ('~`','!1','@2','#3','$4','%5','^6','&7','*8','(9',')0','_-','+=')]+[('delete',1.5,'r')])
    lay(2,[('tab',1.5,'l')]+[(c,1,'c') for c in 'QWERTYUIOP']+[('{[',1,'2'),('}]',1,'2'),('|\\',1,'2')])
    lay(3,[('caps lock',1.75,'l')]+[(c,1,'c') for c in 'ASDFGHJKL']+[(':;',1,'2'),('"\'',1,'2'),('return',1.75,'r')])
    lay(4,[('shift',2.25,'l')]+[(c,1,'c') for c in 'ZXCVBNM']+[('<,',1,'2'),('>.',1,'2'),('?/',1,'2'),('shift',2.25,'r')])
    lay(5,[('fn',1,'l'),('control',1,'f'),('option',1,'f'),('command',1.25,'r'),('',5,''),('command',1.25,'l'),('option',1,'f')])
    key(11.5,1,5,1,.5); key(12.5,1,5,0,.5); key(12.5,1,5,1,.5); key(13.5,1,5,1,.5)
    tx,ty=(x0+14*U+KW/2)*PX,(kt-y0+rh/2)*PX; pen.ellipse((tx-.52*PX,ty-.52*PX,tx+.52*PX,ty+.52*PX),outline=46,width=4)   # Touch ID
    art.save(TMP+'/legends.png'); picture(KEY,TMP+'/legends.png','',-KW/2,kt-KD,KW,KD,strength=.32,mix=(.75,.75,.78))
    # lid, built flat (x y up, z toward the viewer) then stood on the hinge
    LH=21.3; piv=bpy.data.objects.new('piv',None); col.objects.link(piv)
    def onlid(o,y=LH/2): o.parent=piv; o.location=(0,y,0)
    onlid(slab('lid',BW,LH,1.2,-.38,0,ALU,bt=.03,bb=.20,seg=5,n=20,rb=.38))
    onlid(slab('gasket',BW-.14,LH-.14,1.13,-.01,.020,DARK,bt=.018,seg=2,n=20,rb=.31,bottom=False))
    DW=28.96; DH=DW*832/1280; DB=LH-.13-.72-DH      # display: bottom edge above the hinge
    outer=rr(BW-.26,LH-.26,1.07,20,.25); onlid(ring('glass',[(x,y) for x,y in outer],[(x,y+DB+DH/2-LH/2) for x,y in rr(DW,DH,.01,20)],.030,GLASS))
    onlid(slab('glassedge',BW-.26,LH-.26,1.07,0,.030,GLASS,n=20,rb=.25,top=False,bottom=False))
    box=(-DW/2,DB,DW,DH,.030); disp=display(*box); disp.parent=piv
    piv.location=(0,-.28,.15); piv.rotation_euler=(math.radians(90-14),0,0)
    bpy.ops.mesh.primitive_cylinder_add(radius=.27,depth=25.2,location=(0,-.33,-.02),rotation=(0,math.pi/2,0),vertices=32); h=bpy.context.object; h.data.materials.append(DARK); smooth(h.data)
    lights=[('back',(-14,62,58),(0,-10,0),90,34,52000,(.95,.97,1)),('key',(-60,-55,60),(0,-10,3),44,44,26000,(1,.985,.96)),
            ('right',(80,-34,20),(8,-12,0),40,50,30000,(.93,.96,1)),('front',(6,-90,10),(0,-20,0),96,34,46000,(1,1,1))]
    return dict(disp=disp,box=box,lights=lights,az=28,el=19,dist=225,target=(0,-9.4,8.5),frame=41.8,aspect=.86,skin=2048,light=1024,width=1720,px=(1280,832))

# ---------- iPhone Pro, black ----------
def phone():
    W,H,D=7.15,14.96,.83
    TI=mat('titanium',(.085,.085,.092),1,.30); KEYM=mat('button',(.085,.085,.092),1,.26)
    n=TI.node_tree; g=n.nodes.new('ShaderNodeAttribute'); g.attribute_name='flat'; s=n.nodes.new('ShaderNodeSeparateXYZ'); n.links.new(g.outputs['Vector'],s.inputs[0])
    # antenna lines: a thin line of plastic across the frame, near each corner
    def line(sock,at):
        a=n.nodes.new('ShaderNodeMath'); a.operation='ABSOLUTE'; n.links.new(s.outputs[sock],a.inputs[0])
        c=n.nodes.new('ShaderNodeMath'); c.operation='COMPARE'; n.links.new(a.outputs[0],c.inputs[0]); c.inputs[1].default_value=at; c.inputs[2].default_value=.055; return c
    m=n.nodes.new('ShaderNodeMath'); m.operation='MAXIMUM'; n.links.new(line('Y',H/2-1.62).outputs[0],m.inputs[0]); n.links.new(line('X',W/2-1.62).outputs[0],m.inputs[1])
    inv=n.nodes.new('ShaderNodeMath'); inv.operation='SUBTRACT'; inv.inputs[0].default_value=1; n.links.new(m.outputs[0],inv.inputs[1]); n.links.new(inv.outputs[0],n.nodes['Principled BSDF'].inputs['Metallic'])
    R=1.23; f=D/2
    slab('frame',W,H,R,-f,f-.012,TI,bt=.15,bb=.20,seg=8,n=28,top=False)
    slab('lip',W-.24,H-.24,R-.12,f-.10,f,GLASS,bt=.035,seg=4,n=28,top=False,bottom=False)       # the edge of the glass
    i=.032*W; ring('glass',rr(W-.31,H-.31,R-.155,28),rr(W-2*i,H-2*i,.142*W,28),f,GLASS)
    box=(-(W/2-i),-(H/2-i),W-2*i,H-2*i,f); disp=display(*box[:4],f-.004,.142*W,28)
    for x,y,h in ((-1,H/2-H*.196-H*.0215,.043),(-1,H/2-H*.27-H*.037,.074),(-1,H/2-H*.364-H*.037,.074),(1,H/2-H*.294-H*.06,.12)):
        b=slab('key',.30,h*H,.15,-.05,.036,KEYM,bt=.028,seg=3,n=8,bottom=False); b.rotation_euler=(0,x*math.pi/2,0); b.location=(x*W/2,y,0)
    # the two big ones stand behind the phone: head on they only draw its edge, turned they light up the side that comes into view
    lights=[('left',(-24,5,-34),(0,0,0),30,44,2000,(.95,.97,1)),('right',(24,-5,-34),(0,0,0),30,44,2000,(.95,.97,1)),
            ('edge left',(-36,8,2),(0,0,0),16,40,5000,(.95,.97,1)),('edge right',(36,-6,2),(0,0,0),16,40,5000,(.95,.97,1)),
            ('top',(0,42,12),(0,0,0),40,16,5000,(1,1,1)),('front',(-26,20,50),(0,0,0),24,30,3600,(1,.99,.97)),('low',(6,-44,14),(0,0,0),36,14,3200,(1,1,1))]
    return dict(disp=disp,box=box,lights=lights,az=0,el=0,dist=75,target=(0,0,f),frame=W*1.06,aspect=(H+W*.06)/(W*1.06),skin=3072,light=1536,width=760,px=(390,390*(H-2*i)/(W-2*i)))

C=laptop() if LAPTOP else phone()
bpy.context.view_layer.update()

# ---------- one mesh, in camera space: x right, y up, z to the viewer, 0 = the point it turns around ----------
az,el=math.radians(C['az']),math.radians(C['el']); tgt=Vector(C['target'])
if LAPTOP:
    back=Vector((math.sin(az)*math.cos(el),-math.cos(az)*math.cos(el),math.sin(el)))
    rot=back.to_track_quat('Z','Y').to_matrix().to_4x4()
else: rot=Matrix()
VIEW=rot.inverted()@Matrix.Translation(-tgt)
D,FW,AR=C['dist'],C['frame'],C['aspect']
disp=C['disp']; x,y,w,h,z=C['box']; corners=[VIEW@disp.matrix_world@Vector(p) for p in ((x,y+h,z),(x+w,y+h,z),(x+w,y,z),(x,y,z))]    # top left, top right, bottom right, bottom left
parts=[o for o in col.objects if o.type=='MESH']
for o in parts:
    a=o.data.attributes.new('flat','FLOAT_VECTOR','POINT')
    for i,v in enumerate(o.data.vertices): a.data[i].vector=o.matrix_world@v.co       # where it was before the turn, for the pictures
    o.data.transform(VIEW@o.matrix_world); o.parent=None; o.matrix_world=Matrix()
bpy.ops.object.select_all(action='DESELECT')
for o in parts: o.select_set(True)
body=next(o for o in parts if o is not disp); bpy.context.view_layer.objects.active=body; bpy.ops.object.join(); body.name='body'; me=body.data
def pose(yaw,pitch): return Matrix.Rotation(math.radians(-pitch),4,'X')@Matrix.Rotation(math.radians(yaw),4,'Y')
# drop what the viewer never gets to see
bm=bmesh.new(); bm.from_mesh(me); bm.normal_update(); bmesh.ops.triangulate(bm,faces=[f for f in bm.faces if len(f.verts)>4]); bm.faces.ensure_lookup_table()
tree=BVHTree.FromBMesh(bm); seen=[pose(y,p) for y in (-YAW-1,0,YAW+1) for p in (-PITCH-1,0,PITCH+1)]; eyes=[m.inverted()@Vector((0,0,D)) for m in seen]
def visible(f):
    c=f.calc_center_median(); spots=[c]+[v.co.lerp(c,.06) for v in f.verts]
    for e in eyes:
        for q in spots:
            d=e-q
            if d.dot(f.normal)>-.02*D and tree.ray_cast(q+f.normal*.0008+d.normalized()*.0008,d)[0] is None: return True
    return False
gone=[f for f in bm.faces if not visible(f)]
bmesh.ops.delete(bm,geom=gone,context='FACES'); bm.to_mesh(me); bm.free()

# ---------- lights and camera ----------
for n,loc,to,sx,sy,power,color in C['lights']:
    l=bpy.data.lights.new(n,'AREA'); l.shape='RECTANGLE'; l.size=sx; l.size_y=sy; l.energy=power; l.color=color
    o=bpy.data.objects.new(n,l); col.objects.link(o); a,b=VIEW@Vector(loc),VIEW@Vector(to)
    o.matrix_world=VIEW@(Matrix.Translation(loc)@(Vector(to)-Vector(loc)).to_track_quat('-Z','Y').to_matrix().to_4x4())
w=bpy.data.worlds.new('w'); sc.world=w; w.use_nodes=True; w.node_tree.nodes['Background'].inputs[0].default_value=(0,0,0,1)
cam=bpy.data.cameras.new('c'); co=bpy.data.objects.new('c',cam); col.objects.link(co); sc.camera=co; co.location=(0,0,D)
cam.sensor_width=36; cam.sensor_fit='HORIZONTAL'; cam.lens=36*D/FW; cam.clip_end=2000
sc.render.engine='CYCLES'; cy=sc.cycles; cy.device='CPU'; cy.max_bounces=8; cy.sample_clamp_indirect=6; cy.use_adaptive_sampling=True; cy.adaptive_threshold=.012; cy.denoiser='OPENIMAGEDENOISE'
sc.view_settings.view_transform='AgX'; sc.view_settings.look='AgX - Medium High Contrast'
sc.render.image_settings.file_format='PNG'; sc.render.image_settings.color_mode='RGBA'; sc.render.image_settings.color_depth='16'
def load(p):
    i=bpy.data.images.load(p,check_existing=False); i.colorspace_settings.name='Non-Color'; w,h=i.size; a=np.empty(w*h*4,np.float32); i.pixels.foreach_get(a); return a.reshape(h,w,4)[::-1]
def shoot(name,width,samples,denoise=True,bounces=8,clear=False):
    sc.render.resolution_x=width; sc.render.resolution_y=round(width*AR); sc.render.film_transparent=clear; cy.samples=max(2,int(samples*Q)); cy.use_denoising=denoise; cy.max_bounces=bounces
    sc.render.filepath=f'{TMP}/{name}.png'; bpy.ops.render.render(write_still=True); return load(sc.render.filepath)

# ---------- the picture at rest ----------
def still():
    RW=round(C['width']*(1.5 if Q==1 else 1))
    r=shoot('out',RW,110)[...,:3]
    m=shoot('mask',RW,48,False,0,True)[...,3]
    h,w=m.shape; rgb=np.where(m[...,None]>0,r/np.maximum(m,1e-4)[...,None],0); out=np.clip(np.dstack([rgb,m]),0,1)*255
    im=Image.fromarray(np.clip(out+.5,0,255).astype('uint8'),'RGBA')
    if w>C['width']: im=im.convert('RGBa').resize((C['width'],round(h*C['width']/w)),Image.LANCZOS).convert('RGBA')
    # the page draws the screen itself, so leave it black here
    k=im.width; hole=Image.new('L',im.size,0); ImageDraw.Draw(hole).polygon([(k*(.5+c.x*D/(D-c.z)/FW),k*(AR/2-c.y*D/(D-c.z)/FW)) for c in corners],fill=255)
    if not LAPTOP: hole=Image.new('L',im.size,0); a,b=corners[0],corners[2]; ImageDraw.Draw(hole).rounded_rectangle([k*(.5+a.x/FW),k*(AR/2-a.y/FW),k*(.5+b.x/FW),k*(AR/2-b.y/FW)],k*.142*7.15/FW,fill=255)
    im.paste((0,0,0,255),mask=hole.filter(ImageFilter.MinFilter(7)))
    im.save(f'{OUT}/{NAME}.webp',quality=86,alpha_quality=90,method=6); size=im.size
    print(size)
if os.environ.get('STILL')!='0': still()

# ---------- unwrap ----------
uvl=me.uv_layers.new(name='skin'); me.uv_layers.active=uvl
# done in the pose it was built in, so straight edges run straight along the pixels
n=len(me.vertices)*3; there=np.empty(n,np.float32); me.vertices.foreach_get('co',there); built=np.empty(n,np.float32); me.attributes['flat'].data.foreach_get('vector',built); me.vertices.foreach_set('co',built); me.update()
bpy.ops.object.select_all(action='DESELECT'); body.select_set(True); bpy.context.view_layer.objects.active=body
bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.uv.smart_project(angle_limit=math.radians(60),island_margin=0,area_weight=.3,correct_aspect=True,scale_to_bounds=False)
bpy.ops.object.mode_set(mode='OBJECT')
def tidy():
    """lay every piece out flat and straight. A thin frame around nothing wastes the space inside it, so take it apart into its four sides"""
    uv=me.uv_layers['skin'].data; up=list(range(len(me.polygons)))
    def top(i):
        while up[i]!=i: up[i]=up[up[i]]; i=up[i]
        return i
    at={}
    for p in me.polygons:
        for l in p.loop_indices:
            k=(me.loops[l].vertex_index,round(uv[l].uv.x,5),round(uv[l].uv.y,5)); q=at.setdefault(k,p.index); up[top(p.index)]=top(q)
    isles={}
    for p in me.polygons: isles.setdefault(top(p.index),[]).append(p)
    for i,ps in enumerate(isles.values()):
        n=max(ps,key=lambda p:p.area).normal; u=Vector((0,1,0) if abs(n.x)>.7 else (1,0,0)); u=(u-n*u.dot(n)).normalized(); v=n.cross(u)
        if abs(n.x)>.7:      # the sides of the lid lean back with it, turn those along their length
            c=np.array([me.vertices[i].co for p in ps for i in p.vertices]); c-=c.mean(0); e=np.array([c@u,c@v]); w,q=np.linalg.eigh(e@e.T); a=q[:,1]; u,v=(u*float(a[0])+v*float(a[1])).normalized(),None; v=n.cross(u)
        for p in ps:
            for l in p.loop_indices: c=me.vertices[me.loops[l].vertex_index].co; uv[l].uv=(c.dot(u)*.01+i%40,c.dot(v)*.01+i//40)
        pts=np.array([uv[l].uv for p in ps for l in p.loop_indices]); lo,hi=pts.min(0),pts.max(0); size=np.maximum(hi-lo,1e-9)
        area=sum(abs(sum(uv[a].uv.cross(uv[b].uv) for a,b in zip(p.loop_indices,[*p.loop_indices[1:],p.loop_indices[0]])))/2 for p in ps)
        if len(ps)<12 or area>.3*size[0]*size[1]: continue
        for p in ps:
            c=(np.mean([uv[l].uv for l in p.loop_indices],0)-lo)/size-.5; n=(1 if abs(c[0])>abs(c[1]) else 3)+(c[0]>0 if abs(c[0])>abs(c[1]) else c[1]>0)
            for l in p.loop_indices: uv[l].uv=(uv[l].uv.x+50*n,uv[l].uv.y)
tidy()
SM=next(i for i,x in enumerate(me.materials) if x.name=='screen')
def screen_uv(v):
    for p in me.polygons:
        if p.material_index==SM:
            for l in p.loop_indices: me.uv_layers['skin'].data[l].uv=v
screen_uv((0,0)); bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT'); bpy.ops.uv.select_all(action='SELECT')
bpy.ops.uv.pack_islands(udim_source='CLOSEST_UDIM',rotate=True,rotate_method='CARDINAL',scale=True,margin_method='FRACTION',margin=.004,shape_method='CONCAVE'); bpy.ops.object.mode_set(mode='OBJECT')
me.vertices.foreach_set('co',there); me.update()
A,B=C['skin'],C['light']
# the pieces don't reach the top, so leave off what's empty there. Whole steps of 1/32, which fits every size
TALL=math.ceil((.004+.992*max(l.uv.y for l in me.uv_layers['skin'].data)+.004)*32)/32; TALL=min(TALL,1); AH,BH=round(A*TALL),round(B*TALL)
for l in me.uv_layers['skin'].data: l.uv=(.004+.992*l.uv.x,(.004+.992*l.uv.y)/TALL)
screen_uv((.5/A,.5/AH))        # the very corner stays black
# ---------- light ----------
def bake(size,high,samples,name):
    im=bpy.data.images.new(name,size,high,float_buffer=True,alpha=True); im.colorspace_settings.name='Linear Rec.709'
    for m in me.materials:
        t=m.node_tree; n=t.nodes.get('bake') or t.nodes.new('ShaderNodeTexImage'); n.name='bake'; n.image=im; t.nodes.active=n; n.select=True
    cy.samples=max(4,int(samples*Q)); cy.max_bounces=8; b=sc.render.bake; b.view_from='ACTIVE_CAMERA'; b.margin=0; b.use_clear=True
    bpy.ops.object.bake(type='COMBINED'); return im
def finish(im,size,high):
    """grow every piece a bit past its edge, denoise, and put it through the same film look as the picture"""
    raw=np.empty(size*high*4,np.float32); im.pixels.foreach_get(raw); a=raw.reshape(high,size,4); has=a[...,3]>.5; a[~has]=0
    for _ in range(size//128):
        total=np.zeros_like(a[...,:3]); count=np.zeros((high,size,1),np.float32)
        for dy,dx in ((0,1),(0,-1),(1,0),(-1,0)): total+=np.roll(a[...,:3]*has[...,None],(dy,dx),(0,1)); count[...,0]+=np.roll(has,(dy,dx),(0,1))
        new=~has&(count[...,0]>0); a[new,:3]=(total/np.maximum(count,1))[new]; has|=new
    a[...,3]=1; im.pixels.foreach_set(raw); im.update()
    s2=bpy.data.scenes.new('d'); s2.use_nodes=True; t=s2.node_tree; t.nodes.clear(); i=t.nodes.new('CompositorNodeImage'); i.image=im; d=t.nodes.new('CompositorNodeDenoise'); d.prefilter='NONE'; o=t.nodes.new('CompositorNodeComposite')
    t.links.new(i.outputs[0],d.inputs[0]); t.links.new(d.outputs[0],o.inputs[0]); s2.render.resolution_x,s2.render.resolution_y=size,high; s2.view_settings.view_transform='AgX'; s2.view_settings.look=sc.view_settings.look
    s2.render.image_settings.file_format='PNG'; s2.render.image_settings.color_depth='16'; s2.render.filepath=f'{TMP}/{im.name}.png'
    im.pack(); bpy.ops.render.render(write_still=True,scene=s2.name); return load(s2.render.filepath)[...,:3].copy()
skin=finish(bake(A,AH,96,'skin'),A,AH); skin[-4:,:4]=0
Image.fromarray((np.clip(skin,0,1)*255+.5).astype('uint8')).save(f'{OUT}/{NAME}-skin.webp',quality=90,method=6)
rest=finish(bake(B,BH,100,'rest'),B,BH); sheet=np.zeros((2*BH,2*B,3),np.float32)
for k,(y,p) in enumerate(((YAW,0),(-YAW,0),(0,PITCH),(0,-PITCH))):
    body.matrix_world=pose(y,p); bpy.context.view_layer.update(); d=finish(bake(B,BH,100,f'pose{k}'),B,BH)-rest; d[-2:,:2]=0
    sheet[(k//2)*BH:(k//2+1)*BH,(k%2)*B:(k%2+1)*B]=d
body.matrix_world=Matrix()
Image.fromarray((np.clip(.5+sheet/2,0,1)*255+.5).astype('uint8')).save(f'{OUT}/{NAME}-light.webp',quality=90,method=6)

# ---------- the model ----------
me.calc_loop_triangles(); uv=me.uv_layers['skin'].data; R=max(abs(c) for v in me.vertices for c in v.co)*1.0001
ids={}; verts=[]; tris=[]
for t in me.loop_triangles:
    for l in t.loops:
        c=me.vertices[me.loops[l].vertex_index].co; u=uv[l].uv
        k=(*(round(x/R*32767) for x in c),round(u.x*65535),round((1-u.y)*65535))
        if k not in ids: ids[k]=len(verts); verts.append(k)
        tris.append(ids[k])
v=np.array(verts); assert len(v)<65536
# numbers are stored per column and as steps from the one before, that packs much smaller
def steps(a,t): return np.diff(np.asarray(a,np.int64),prepend=0).astype(t).tobytes()
blob=struct.pack('<II',len(v),len(tris))+b''.join(steps(v[:,i],np.uint16) for i in range(5))+steps(tris,np.uint16)
open(f'{OUT}/{NAME}-model.gz','wb').write(gzip.compress(blob,9,mtime=0))

# ---------- numbers for the page ----------
f3=lambda a:'['+', '.join(f'{x:.4f}'.rstrip('0').rstrip('.') for x in a)+']'
print('verts',len(v),'triangles',len(tris)//3)
print(f"{NAME}: {{ size: {R:.4f}, distance: {D}, frame: {FW:.4f}, screen: [{', '.join(f3(c) for c in corners)}]"+' }')
sx,sy=C['px']; pts=[(1000*(.5+c.x*D/(D-c.z)/FW),1000*(AR/2-c.y*D/(D-c.z)/FW)) for c in corners]; M=[]; V=[]
for (x,y),(X,Y) in zip(((0,0),(sx,0),(sx,sy),(0,sy)),pts): M+=[[x,y,1,0,0,0,-X*x,-X*y],[0,0,0,x,y,1,-Y*x,-Y*y]]; V+=[X,Y]
q=np.linalg.solve(M,V); g=lambda v:f'{v:.8f}'.rstrip('0').rstrip('.')
print(f"for a 1000px wide picture: matrix3d({g(q[0])}, {g(q[3])}, 0, {g(q[6])}, {g(q[1])}, {g(q[4])}, 0, {g(q[7])}, 0, 0, 1, 0, {g(q[2])}, {g(q[5])}, 0, 1)")
