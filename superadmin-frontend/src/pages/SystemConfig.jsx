import React, { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { 
  Globe, CreditCard, Save, RefreshCw, CheckCircle2, AlertCircle, Palette
} from 'lucide-react';
import ThemeSelector from '../themes/ThemeSelector';

// Backend route is GET/PUT /superadmin/platform-settings (api base already
// includes /api/superadmin). Only keys in savePlatformSettingsSchema are
// shown here — anything else would be silently stripped server-side and
// the save would be fake.
const SUPPORTED_KEYS = [
    'maintenance_mode', 'registration_open', 'platform_name', 'support_email',
    'default_trial_days', 'allow_impersonation', 'onboarding_required',
];

const fetchConfig = async () => {
    return await api.get('/platform-settings');
};

const updateConfig = async (settings) => {
    const payload = {};
    for (const key of SUPPORTED_KEYS) {
        if (settings[key] !== undefined) payload[key] = settings[key];
    }
    // Numeric fields arrive from inputs as strings; the schema wants numbers.
    if (payload.default_trial_days !== undefined) {
        payload.default_trial_days = Number(payload.default_trial_days) || 0;
    }
    return await api.put('/platform-settings', payload);
};

export default function SystemConfig() {
    const queryClient = useQueryClient();
    const { data: response, isLoading, isError } = useQuery({
        queryKey: ['system-config'],
        queryFn: fetchConfig
    });

    const mutation = useMutation({
        mutationFn: updateConfig,
        onSuccess: () => {
            queryClient.invalidateQueries(['system-config']);
        }
    });

    const [localSettings, setLocalSettings] = useState({});

    useEffect(() => {
        if (response?.data) setLocalSettings(response.data);
    }, [response]);

    const handleSave = () => {
        mutation.mutate(localSettings);
    };

    if (isLoading) return <div className="p-8 text-slate-500 font-black animate-pulse">LOADING CORE CONFIG...</div>;

    if (isError) return (
        <div className="p-8">
            <div className="bg-red-500/10 border border-red-500/20 rounded-2xl p-6 flex items-center gap-3 text-red-400 max-w-xl">
                <AlertCircle size={20} />
                <span className="text-xs font-black uppercase tracking-widest">Could not load platform settings from the server. Nothing shown here is editable until it loads.</span>
            </div>
        </div>
    );

    const sections = [
        { 
            id: 'branding', 
            title: 'Platform Branding', 
            icon: Globe,
            fields: [
                { key: 'platform_name', label: 'Platform Name', type: 'text', placeholder: 'MSRM' },
                { key: 'support_email', label: 'Support Email', type: 'email', placeholder: 'support@example.com' }
            ]
        },
        {
            id: 'access',
            title: 'Access & Trial',
            icon: CreditCard,
            fields: [
                { key: 'default_trial_days', label: 'Default Trial Days', type: 'number', placeholder: '14' },
                { key: 'registration_open', label: 'Registration Open', type: 'toggle' },
                { key: 'maintenance_mode', label: 'Maintenance Mode', type: 'toggle' },
                { key: 'allow_impersonation', label: 'Allow Impersonation', type: 'toggle' },
                { key: 'onboarding_required', label: 'Onboarding Required', type: 'toggle' }
            ]
        },
        {
            id: 'appearance',
            title: 'Platform Theme',
            icon: Palette,
            isSpecial: true,
            render: () => (
                <div className="bg-slate-950 p-6 rounded-2xl border border-slate-800">
                    <ThemeSelector />
                </div>
            )
        }
    ];

    return (
        <div className="max-w-6xl space-y-8 pb-20">
            <div className="flex items-center justify-between">
                <div>
                    <h2 className="text-3xl font-black text-white tracking-tight uppercase italic">System Config</h2>
                    <p className="text-slate-500 font-bold uppercase tracking-widest text-[10px] mt-1">Platform Governance • Essential Settings Only</p>
                </div>
            </div>

            {isError && (
                <div className="bg-rose-500/10 border border-rose-500/30 rounded-2xl p-4 flex items-center gap-3 text-rose-300">
                    <AlertCircle size={18} />
                    <span className="text-xs font-bold">Couldn&apos;t load system config from the API — values below are blank/defaults, not saved settings. Saving is disabled until config loads. Use the main app&apos;s Platform Settings instead.</span>
                </div>
            )}
            {mutation.isError && (
                <div className="bg-rose-500/10 border border-rose-500/30 rounded-2xl p-4 flex items-center gap-3 text-rose-300 max-w-md">
                    <AlertCircle size={18} />
                    <span className="text-[10px] font-black uppercase tracking-widest">Save failed — settings were NOT saved</span>
                </div>
            )}
            {mutation.isSuccess && (
                <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-4 flex items-center gap-3 text-emerald-400 max-w-md">
                    <CheckCircle2 size={18} />
                    <span className="text-[10px] font-black uppercase tracking-widest">Settings saved ✅</span>
                </div>
            )}

            <div className="grid grid-cols-2 gap-8">
                {sections.map((section) => (
                    <div key={section.id} className="bg-slate-900 border border-slate-800 rounded-[2.5rem] p-10 flex flex-col h-full hover:border-indigo-500/30 transition-colors">
                        <div className="flex items-center justify-between mb-8">
                            <div className="flex items-center gap-4">
                                <div className="w-12 h-12 rounded-2xl bg-slate-800 flex items-center justify-center text-indigo-400 group">
                                    <section.icon size={24} className="group-hover:rotate-12 transition-transform" />
                                </div>
                                <h3 className="text-sm font-black text-white uppercase tracking-[0.2em] italic">{section.title}</h3>
                            </div>
                        </div>
                        
                        <div className="flex-grow">
                            {section.isSpecial ? section.render() : (
                                <div className="space-y-6">
                                    {section.fields.map((field) => (
                                        <div key={field.key}>
                                            <label className="block text-[10px] font-black text-slate-500 uppercase tracking-widest mb-2 ml-1">{field.label}</label>
                                            {field.type === 'toggle' ? (
                                                <button 
                                                    onClick={() => setLocalSettings({...localSettings, [field.key]: !localSettings[field.key]})}
                                                    className={`w-14 h-7 rounded-full p-1 transition-all ${localSettings[field.key] ? 'bg-indigo-600' : 'bg-slate-800'}`}
                                                >
                                                    <div className={`w-5 h-5 bg-white rounded-full transition-all ${localSettings[field.key] ? 'translate-x-7' : 'translate-x-0'}`} />
                                                </button>
                                            ) : (
                                                <input 
                                                    type={field.type}
                                                    value={localSettings[field.key] || ''}
                                                    onChange={(e) => setLocalSettings({...localSettings, [field.key]: e.target.value})}
                                                    placeholder={field.placeholder}
                                                    className="w-full bg-slate-950 border border-slate-800 rounded-2xl px-5 py-4 text-xs font-bold text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all placeholder:text-slate-800"
                                                />
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        <button
                            onClick={handleSave}
                            disabled={mutation.isPending || isError}
                            title={isError ? 'Config failed to load — saving disabled' : undefined}
                            className="mt-8 flex items-center justify-center gap-3 w-full py-4 bg-slate-800 hover:bg-indigo-600 rounded-2xl text-[10px] font-black text-white uppercase tracking-widest transition-all disabled:opacity-50"
                        >
                            {mutation.isPending ? <RefreshCw className="animate-spin text-white" size={16} /> : <Save size={16} />}
                            {mutation.isPending ? 'Saving...' : 'Update Section'}
                        </button>
                    </div>
                ))}
            </div>
        </div>
    );
}
