using System;
using System.Runtime.InteropServices;

// Tiny P/Invoke bridge used by patch-resources.ps1.
//
// It is compiled by the Windows-bundled csc.exe at build time instead of using
// Add-Type, because Add-Type's CodeDom compiler fails with "client does not
// have the required privilege" when PowerShell is spawned by Node on some
// locked-down machines.
namespace SCUMSwitcher
{
    public static class ResUpdater
    {
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr BeginUpdateResource(string pFileName, bool bDeleteExistingResources);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateResource(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool EndUpdateResource(IntPtr hUpdate, bool fDiscard);
    }
}
